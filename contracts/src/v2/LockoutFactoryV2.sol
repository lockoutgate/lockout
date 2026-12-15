// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {LockoutFactory} from "../LockoutFactory.sol";

/// @notice A separate clone registry with its own immutable account implementation.
contract LockoutFactoryV2 is LockoutFactory {
    constructor(address usdg_, address registry_, address implementation_, address v3_, address meta_, address v4_)
        LockoutFactory(usdg_, registry_, implementation_, v3_, meta_, v4_)
    {}
}
