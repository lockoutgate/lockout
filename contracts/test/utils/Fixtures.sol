// SPDX-License-Identifier: MIT
// Fixture fill amounts are bounded by the small per-test balances.
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LockoutFactory} from "../../src/LockoutFactory.sol";
import {LockoutAccount} from "../../src/LockoutAccount.sol";
import {LockoutLens} from "../../src/LockoutLens.sol";
import {PoolKey, Venue, Rules, IV4Manager} from "../../src/interfaces/Markets.sol";

contract Token is ERC20 {
    uint8 private immutable _decimals;
    bool public paused;
    bool public oraclePaused;

    constructor(uint8 decimals_) ERC20("Test Asset", "ASSET") { _decimals = decimals_; }
    function decimals() public view override returns (uint8) { return _decimals; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function burn(uint256 amount) external { _burn(msg.sender, amount); }
    function setFlags(bool paused_, bool oraclePaused_) external { (paused, oraclePaused) = (paused_, oraclePaused_); }
}

contract Feed {
    uint8 public constant decimals = 8;
    int256 private _answer;
    uint256 private _time;
    bool private _fails;
    error NoObservation();

    function set(int256 answer, uint256 time, bool fails) external { (_answer, _time, _fails) = (answer, time, fails); }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (_fails) revert NoObservation();
        return (1, _answer, _time, _time, 1);
    }
}

contract Registry {
    mapping(address => bool) public isBlocked;
    function set(address account, bool blocked) external { isBlocked[account] = blocked; }
}

interface ICallbacks {
    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external;
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

contract Pool {
    address public immutable factory;
    address public immutable token0;
    address public immutable token1;
    uint24 public constant fee = 500;
    int24 public constant tickSpacing = 10;
    uint256 public fillInput;
    uint256 public fillOutput;

    constructor(address factory_, address a, address b) {
        factory = factory_;
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function fill(uint256 input, uint256 output) external { (fillInput, fillOutput) = (input, output); }

    function swap(address recipient, bool zeroForOne, int256 amount, uint160, bytes calldata data)
        external returns (int256, int256)
    {
        require(amount > 0);
        address input = zeroForOne ? token0 : token1;
        address output = zeroForOne ? token1 : token0;
        uint256 prior = IERC20(input).balanceOf(address(this));
        if (fillOutput != 0) require(IERC20(output).transfer(recipient, fillOutput));
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 inDelta = int256(fillInput);
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 outDelta = -int256(fillOutput);
        (int256 delta0, int256 delta1) = zeroForOne ? (inDelta, outDelta) : (outDelta, inDelta);
        ICallbacks(msg.sender).uniswapV3SwapCallback(delta0, delta1, data);
        require(IERC20(input).balanceOf(address(this)) == prior + fillInput);
        return (delta0, delta1);
    }
}

contract PoolRegistry {
    mapping(bytes32 => address) private _pools;
    mapping(address => bool) public isPool;

    function add(Pool pool) external {
        _pools[keccak256(abi.encode(pool.token0(), pool.token1()))] = address(pool);
        isPool[address(pool)] = true;
    }

    function getPool(address a, address b, uint24) external view returns (address) { return _get(a, b); }
    function getPool(address a, address b, int24) external view returns (address) { return _get(a, b); }
    function _get(address a, address b) private view returns (address) { return _pools[keccak256(abi.encode(a, b))]; }
}

abstract contract Fixture is Test {
    uint256 internal constant USD = 1e6;
    uint256 internal constant SHARE = 1e18;
    uint256 internal constant BOND = 1e18;
    address internal constant AGENT = address(0xa11);
    address internal constant OUTSIDER = address(0xa22);
    Token internal cash;
    Token internal bond;
    Token internal a;
    Token internal b;
    Feed internal feedA;
    Feed internal feedB;
    Registry internal registry;
    PoolRegistry internal pools;
    Pool internal poolA;
    Pool internal poolB;
    bytes32 internal refA;
    bytes32 internal refB;
    LockoutAccount internal implementation;
    LockoutAccount internal account;
    LockoutFactory internal factory;
    LockoutLens internal lens;

    function setUp() public virtual {
        vm.warp(1_797_864_000);
        cash = new Token(6);
        bond = new Token(18);
        registry = new Registry();
        pools = new PoolRegistry();
        implementation = new LockoutAccount();
        factory = new LockoutFactory(
            address(cash), address(registry), address(implementation), address(pools), address(pools), address(pools)
        );
        lens = new LockoutLens(factory);
        bond.mint(address(this), 1e27);
        factory.setToken(address(bond), BOND);
        (a, feedA, poolA, refA) = _market(true);
        (b, feedB, poolB, refB) = _market(true);
        account = LockoutAccount(factory.createAccount(AGENT));
        cash.mint(address(this), 100_000 * USD);
        cash.approve(address(account), type(uint256).max);
        bond.approve(address(account), type(uint256).max);
        account.depositUsdg(10_000 * USD);
    }

    function _market(bool fed) internal returns (Token stock, Feed feed, Pool pool, bytes32 ref) {
        stock = new Token(18);
        feed = new Feed();
        feed.set(100e8, block.timestamp, false);
        pool = new Pool(address(pools), address(cash), address(stock));
        pools.add(pool);
        factory.listAsset(address(stock), fed ? address(feed) : address(0));
        ref = factory.listPool(address(stock), Venue.UNI_V3, abi.encode(address(pool)));
        stock.mint(address(pool), 1_000_000 * SHARE);
        cash.mint(address(pool), 100_000_000 * USD);
    }

    function _rules() internal pure returns (Rules memory) {
        return Rules(10 * USD, 500 * USD, 100_000 * USD, 0, 0, 0, 90_000, 2_000, false, false);
    }

    function _seal(Rules memory rules) internal {
        account.seal(rules, uint64(block.timestamp + 1 hours), BOND);
    }

    function _bell() internal { vm.warp(account.unlockAt()); account.release(); }

    function _carryBoth() internal {
        feedA.set(110e8, block.timestamp, false);
        _seal(_rules());
        poolA.fill(110 * USD, SHARE);
        poolB.fill(100 * USD, SHARE);
        account.buy(address(a), 110 * USD, SHARE, refA);
        account.buy(address(b), 100 * USD, SHARE, refB);
        _bell();
        feedA.set(100e8, block.timestamp, true);
        _seal(_rules());
    }
}
