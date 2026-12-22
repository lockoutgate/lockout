// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {PoolInfo} from "lockout/src/interfaces/Markets.sol";

interface IV2Registry {
    function isAccount(address account) external view returns (bool);
    function isListed(address stock) external view returns (bool);
    function pools(bytes32 ref) external view returns (PoolInfo memory);
}

interface IV2Account {
    function factory() external view returns (address);
    function owner() external view returns (address);
    function agent() external view returns (address);
    function sealed_() external view returns (bool);
    function sessionId() external view returns (uint64);
    function unlockAt() external view returns (uint64);
    function buy(address stock, uint256 usdgIn, uint256 minSharesOut, bytes32 poolRef) external returns (uint256);
}

/// @notice A shared v2 agent. An executor can choose one of the owner's exact orders once.
contract ScopedBuyDelegate {
    IV2Registry public constant FACTORY = IV2Registry(0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2);

    struct Candidate {
        address stock;
        bytes32 poolRef;
        uint256 minSharesOut;
    }

    struct Terms {
        address executor;
        uint64 expiresAt;
        uint256 usdgIn;
        Candidate[] candidates;
    }

    struct Grant {
        bytes32 id;
        uint64 revision;
        bool cancelled;
        bool consumed;
        uint8 choice;
        uint256 sharesOut;
        Terms terms;
    }

    mapping(bytes32 scope => Grant) private _grants;

    error WrongChain();
    error UnknownAccount();
    error NotOwner();
    error WrongSession();
    error InvalidTerms();
    error InvalidCandidate();
    error StaleGrant();
    error WrongExecutor();
    error WrongAgent();
    error Expired();
    error AlreadyConsumed();

    event GrantConfigured(
        address indexed account,
        uint64 indexed sessionId,
        address indexed owner,
        bytes32 grantId,
        uint64 revision,
        Terms terms
    );
    event GrantCancelled(
        address indexed account, uint64 indexed sessionId, address indexed owner, bytes32 grantId, uint64 revision
    );
    event GrantConsumed(
        address indexed account,
        uint64 indexed sessionId,
        address indexed executor,
        bytes32 grantId,
        uint8 choice,
        uint256 sharesOut
    );

    function _scope(address account, uint64 sessionId) private view returns (bytes32 key, address owner) {
        if (block.chainid != 4663) revert WrongChain();
        if (!FACTORY.isAccount(account) || IV2Account(account).factory() != address(FACTORY)) revert UnknownAccount();
        owner = IV2Account(account).owner();
        if (owner == address(0)) revert UnknownAccount();
        key = keccak256(abi.encode(block.chainid, FACTORY, owner, account, sessionId));
    }

    function _editable(address account, uint64 sessionId) private view returns (bytes32 key) {
        address owner;
        (key, owner) = _scope(account, sessionId);
        if (msg.sender != owner) revert NotOwner();
        IV2Account a = IV2Account(account);
        if (a.sealed_() || uint256(a.sessionId()) + 1 != sessionId) revert WrongSession();
    }

    function grant(address account, uint64 sessionId) external view returns (Grant memory) {
        (bytes32 key,) = _scope(account, sessionId);
        return _grants[key];
    }

    /// @dev The revision advances on every edit, including cancellation.
    function configureGrant(address account, uint64 sessionId, uint64 expectedRevision, Terms calldata terms)
        external
        returns (bytes32 grantId)
    {
        bytes32 key = _editable(account, sessionId);
        Grant storage g = _grants[key];
        if (g.revision != expectedRevision) revert StaleGrant();
        address executor = terms.executor;
        uint256 n = terms.candidates.length;
        // The account converts the input to a signed amount at the trading venue.
        if (
            executor == address(0) || executor == account || executor == msg.sender || executor == address(this)
                || n == 0 || n > 3 || terms.usdgIn == 0 || terms.usdgIn > uint256(type(int256).max)
                || terms.expiresAt <= block.timestamp
        ) revert InvalidTerms();

        for (uint256 i; i < n; ++i) {
            Candidate calldata c = terms.candidates[i];
            if (
                c.stock == address(0) || c.minSharesOut == 0 || c.poolRef == bytes32(0) || !FACTORY.isListed(c.stock)
                    || FACTORY.pools(c.poolRef).stock != c.stock
            ) revert InvalidCandidate();
            for (uint256 j; j < i; ++j) {
                if (terms.candidates[j].stock == c.stock) revert InvalidCandidate();
            }
        }

        ++g.revision;
        grantId = keccak256(abi.encode(address(this), key, g.revision, terms));
        g.id = grantId;
        g.cancelled = false;
        g.terms = terms;
        emit GrantConfigured(account, sessionId, msg.sender, grantId, g.revision, terms);
    }

    function cancelGrant(address account, uint64 sessionId, bytes32 grantId) external {
        Grant storage g = _grants[_editable(account, sessionId)];
        if (grantId == bytes32(0) || g.id != grantId || g.cancelled) revert StaleGrant();
        g.cancelled = true;
        emit GrantCancelled(account, sessionId, msg.sender, grantId, ++g.revision);
    }

    /// @param choice Zero-based position in the reviewed grant.
    /// @return sharesOut Zero when the account latches its loss limit without a fill.
    function executeBuy(address account, uint64 sessionId, bytes32 grantId, uint8 choice)
        external
        returns (uint256 sharesOut)
    {
        (bytes32 key,) = _scope(account, sessionId);
        IV2Account a = IV2Account(account);
        if (!a.sealed_() || sessionId != a.sessionId()) revert WrongSession();
        if (a.agent() != address(this)) revert WrongAgent();
        Grant storage g = _grants[key];
        if (grantId == bytes32(0) || g.id != grantId || g.cancelled) revert StaleGrant();
        if (g.consumed) revert AlreadyConsumed();
        Terms storage t = g.terms;
        if (msg.sender != t.executor) revert WrongExecutor();
        if (block.timestamp >= t.expiresAt || block.timestamp >= a.unlockAt()) revert Expired();
        if (choice >= t.candidates.length) revert InvalidCandidate();

        // v2 pool references are append-only. The account applies its own market checks.
        Candidate storage c = t.candidates[choice];
        g.consumed = true;
        g.choice = choice;
        sharesOut = a.buy(c.stock, t.usdgIn, c.minSharesOut, c.poolRef);
        g.sharesOut = sharesOut;
        emit GrantConsumed(account, sessionId, msg.sender, grantId, choice, sharesOut);
    }
}
