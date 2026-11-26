// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {LockoutAccount} from "../src/LockoutAccount.sol";
import {LockoutFactory} from "../src/LockoutFactory.sol";
import {LockoutLens} from "../src/LockoutLens.sol";
import {Rhc} from "../test/utils/Rhc.sol";

/// @notice Deploy using a local execution context.
contract DeployFork {
    function run() external returns (LockoutFactory factory, LockoutAccount implementation, LockoutLens lens) {
        implementation = new LockoutAccount();
        factory = new LockoutFactory(
            Rhc.USDG, Rhc.REGISTRY, address(implementation), Rhc.V3_FACTORY, Rhc.META_FACTORY, Rhc.V4_MANAGER
        );
        factory.transferOwnership(msg.sender);
        lens = new LockoutLens(factory);
    }
}
