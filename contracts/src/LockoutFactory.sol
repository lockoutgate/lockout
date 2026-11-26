// SPDX-License-Identifier: MIT
// Bond increases intentionally follow chain time.
pragma solidity 0.8.35;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Venue, PoolKey, PoolInfo, IV3Pool, IV3Factory, IMetaFactory, IV4Manager, IFeed}
    from "./interfaces/Markets.sol";
import {MarketChecks} from "./lib/MarketChecks.sol";

interface IAccountInitializer {
    function initialize(address owner, address agent, address factory) external;
}

contract LockoutFactory is Ownable2Step {
    uint256 public constant MAX_MIN_BOND_PER_DAY_BPS = 10;
    uint64 public constant MIN_BOND_INCREASE_COOLDOWN = 24 hours;
    uint256 private constant V4_POOLS_SLOT = 6;

    address public immutable usdg;
    address public immutable registry;
    address public immutable accountImplementation;
    address public immutable uniV3Factory;
    address public immutable metadexFactory;
    address public immutable poolManager;

    address public token;
    uint256 public initialTokenSupply;
    uint256 public minBondPerDay;
    uint256 public maxMinBondPerDay;
    uint64 public lastMinBondIncreaseAt;
    uint256 public feedSeq;

    mapping(address => address) public assetFeed;
    mapping(address => uint256) public feedSeqOf;
    mapping(address => bool) public isListed;
    mapping(address => bool) public isAccount;
    mapping(bytes32 => PoolInfo) private _pools;
    mapping(address => bytes32[]) private _poolRefs;
    address[] private _assets;

    error BadAddress();
    error BadAsset(address stock);
    error BadAgent();
    error TokenAlreadySet();
    error TokenNotSet();
    error ZeroAmount();
    error BondCapExceeded(uint256 requested, uint256 cap);
    error BondIncreaseTooFast(uint64 nextAllowedAt);
    error BondIncreaseTooLarge(uint256 requested, uint256 maxAllowed);
    error AssetAlreadyListed(address stock);
    error FeedAlreadySet(address stock);
    error BadFeed(address feed);
    error BadPool();
    error PoolAlreadyListed(bytes32 poolRef);

    event AccountCreated(address indexed owner, address indexed account, address agent);
    event TokenSet(address indexed token, uint256 initialSupply, uint256 initialMinBondPerDay, uint256 maxMinBondPerDay);
    event MinBondPerDaySet(uint256 oldValue, uint256 newValue);
    event AssetListed(address indexed stock, address feed);
    event FeedSet(address indexed stock, address feed);
    event PoolListed(address indexed stock, bytes32 indexed poolRef, uint8 venue, address pool);

    constructor(address usdg_, address registry_, address implementation_, address v3_, address meta_, address v4_)
        Ownable(msg.sender)
    {
        if (usdg_ == address(0) || registry_ == address(0) || implementation_.code.length == 0
            || v3_ == address(0) || meta_ == address(0) || v4_ == address(0)) revert BadAddress();
        usdg = usdg_;
        registry = registry_;
        accountImplementation = implementation_;
        uniV3Factory = v3_;
        metadexFactory = meta_;
        poolManager = v4_;
    }

    function createAccount(address agent) external returns (address account) {
        if (agent == msg.sender) revert BadAgent();
        account = Clones.clone(accountImplementation);
        IAccountInitializer(account).initialize(msg.sender, agent, address(this));
        isAccount[account] = true;
        emit AccountCreated(msg.sender, account, agent);
    }

    function setToken(address token_, uint256 initialMinBondPerDay_) external onlyOwner {
        if (token != address(0)) revert TokenAlreadySet();
        if (token_.code.length == 0 || token_ == usdg || isListed[token_]) revert BadAddress();
        uint256 supply = IERC20(token_).totalSupply();
        if (supply == 0 || initialMinBondPerDay_ == 0) revert ZeroAmount();
        uint256 cap = supply / 1000;
        if (initialMinBondPerDay_ > cap) revert BondCapExceeded(initialMinBondPerDay_, cap);
        token = token_;
        initialTokenSupply = supply;
        maxMinBondPerDay = cap;
        minBondPerDay = initialMinBondPerDay_;
        lastMinBondIncreaseAt = uint64(block.timestamp);
        emit TokenSet(token_, supply, initialMinBondPerDay_, cap);
    }

    function setMinBondPerDay(uint256 next) external onlyOwner {
        if (token == address(0)) revert TokenNotSet();
        if (next == 0) revert ZeroAmount();
        if (next > maxMinBondPerDay) revert BondCapExceeded(next, maxMinBondPerDay);
        uint256 old = minBondPerDay;
        if (next > old) {
            uint64 earliest = lastMinBondIncreaseAt + MIN_BOND_INCREASE_COOLDOWN;
            // forge-lint: disable-next-line(block-timestamp)
            if (block.timestamp < earliest) revert BondIncreaseTooFast(earliest);
            if (next > old * 2) revert BondIncreaseTooLarge(next, old * 2);
            lastMinBondIncreaseAt = uint64(block.timestamp);
        }
        minBondPerDay = next;
        emit MinBondPerDaySet(old, next);
    }

    function listAsset(address stock, address feed) external onlyOwner {
        if (isListed[stock]) revert AssetAlreadyListed(stock);
        if (stock.code.length == 0 || stock == usdg || stock == token
            || IERC20Metadata(stock).decimals() != 18) revert BadAsset(stock);
        if (feed != address(0)) _registerFeed(stock, feed);
        isListed[stock] = true;
        _assets.push(stock);
        emit AssetListed(stock, feed);
    }

    function setFeedOnce(address stock, address feed) external onlyOwner {
        if (!isListed[stock] || assetFeed[stock] != address(0)) revert FeedAlreadySet(stock);
        _registerFeed(stock, feed);
        emit FeedSet(stock, feed);
    }

    function _registerFeed(address stock, address feed) private {
        try IFeed(feed).decimals() returns (uint8 decimals) {
            if (decimals != 8) revert BadFeed(feed);
        } catch { revert BadFeed(feed); }
        if (MarketChecks.read(feed).answer == 0) revert BadFeed(feed);
        feedSeqOf[stock] = ++feedSeq;
        assetFeed[stock] = feed;
    }

    function listPool(address stock, Venue venue, bytes calldata poolSpec) external onlyOwner returns (bytes32 ref) {
        if (!isListed[stock]) revert BadPool();
        PoolInfo memory info = PoolInfo(stock, venue, address(0), PoolKey(address(0), address(0), 0, 0, address(0)));
        if (venue == Venue.UNI_V4) {
            if (poolSpec.length != 160) revert BadPool();
            PoolKey memory key = abi.decode(poolSpec, (PoolKey));
            if (!_pair(stock, key.currency0, key.currency1) || key.hooks != address(0)
                || key.fee & 0x800000 != 0) revert BadPool();
            ref = keccak256(abi.encode(key));
            bytes32 slot = keccak256(abi.encode(ref, V4_POOLS_SLOT));
            if (uint160(uint256(_poolWord(poolManager, abi.encodeCall(IV4Manager.extsload, (slot))))) == 0) {
                revert BadPool();
            }
            info.key = key;
            info.pool = poolManager;
        } else {
            if (poolSpec.length != 32) revert BadPool();
            info.pool = abi.decode(poolSpec, (address));
            ref = bytes32(uint256(uint160(info.pool)));
            _checkV3Pool(stock, info.pool, venue);
        }
        if (_pools[ref].pool != address(0)) revert PoolAlreadyListed(ref);
        _pools[ref] = info;
        _poolRefs[stock].push(ref);
        emit PoolListed(stock, ref, uint8(venue), info.pool);
    }

    function _checkV3Pool(address stock, address pool, Venue venue) private view {
        address factory = venue == Venue.UNI_V3 ? uniV3Factory : metadexFactory;
        if (_poolWord(pool, abi.encodeCall(IV3Pool.factory, ())) != bytes32(uint256(uint160(factory)))) {
            revert BadPool();
        }
        address token0 = address(uint160(uint256(_poolWord(pool, abi.encodeCall(IV3Pool.token0, ())))));
        address token1 = address(uint160(uint256(_poolWord(pool, abi.encodeCall(IV3Pool.token1, ())))));
        if (!_pair(stock, token0, token1)) revert BadPool();
        bytes memory query;
        if (venue == Venue.UNI_V3) {
            uint24 fee = uint24(uint256(_poolWord(pool, abi.encodeCall(IV3Pool.fee, ()))));
            query = abi.encodeCall(IV3Factory.getPool, (token0, token1, fee));
        } else {
            if (_poolWord(factory, abi.encodeCall(IMetaFactory.isPool, (pool))) != bytes32(uint256(1))) revert BadPool();
            int24 spacing = int24(int256(uint256(_poolWord(pool, abi.encodeCall(IV3Pool.tickSpacing, ())))));
            query = abi.encodeCall(IMetaFactory.getPool, (token0, token1, spacing));
        }
        if (_poolWord(factory, query) != bytes32(uint256(uint160(pool)))) revert BadPool();
    }

    function _poolWord(address target, bytes memory data) private view returns (bytes32 result) {
        (bool ok, bytes memory resultData) = target.staticcall(data);
        if (!ok || resultData.length != 32) revert BadPool();
        return abi.decode(resultData, (bytes32));
    }

    function _pair(address stock, address token0, address token1) private view returns (bool) {
        return token0 < token1 && ((token0 == usdg && token1 == stock) || (token0 == stock && token1 == usdg));
    }

    function pools(bytes32 ref) external view returns (PoolInfo memory) { return _pools[ref]; }
    function listedAssets() external view returns (address[] memory) { return _assets; }
    function poolRefsOf(address stock) external view returns (bytes32[] memory) { return _poolRefs[stock]; }
}
