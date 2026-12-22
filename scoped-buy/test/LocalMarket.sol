// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Token} from "lockout/test/utils/Fixtures.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

contract LocalStock is Token {
    string private _ticker;

    constructor(string memory ticker) Token(18) {
        _ticker = ticker;
    }

    function symbol() public view override returns (string memory) {
        return _ticker;
    }
}
