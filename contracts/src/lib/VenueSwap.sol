// SPDX-License-Identifier: MIT
// Signed delta conversions follow sign checks. Packed v4 deltas use signed 128-bit halves.
pragma solidity 0.8.35;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {PoolInfo, PoolKey, Venue, IV3Pool, IV4Manager} from "../interfaces/Markets.sol";

abstract contract VenueSwap {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint160 private constant LOW_PRICE = 4_295_128_740;
    uint160 private constant HIGH_PRICE = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
    address private transient _expectedCallback;
    address private transient _inputToken;
    bool private transient _zeroForOne;
    bool private transient _v4;
    uint256 private transient _remainingInput;

    error BadCallback();

    /// @dev Only a self-call from a checked order can request settlement.
    function executeSwap(PoolInfo calldata info, address input, address output, uint256 amount)
        external returns (uint256 paid, uint256 received)
    {
        if (msg.sender != address(this) || _expectedCallback != address(0)) revert BadCallback();
        uint256 beforeIn = IERC20(input).balanceOf(address(this));
        uint256 beforeOut = IERC20(output).balanceOf(address(this));
        bool zeroForOne = input < output;
        _inputToken = input;
        _zeroForOne = zeroForOne;
        _remainingInput = amount;
        _expectedCallback = info.pool;
        _v4 = info.venue == Venue.UNI_V4;
        if (_v4) {
            IV4Manager(info.pool).unlock(abi.encode(info.key));
        } else {
            IV3Pool(info.pool).swap(address(this), zeroForOne, amount.toInt256(), _priceLimit(zeroForOne), "");
        }
        delete _expectedCallback;
        uint256 afterIn = IERC20(input).balanceOf(address(this));
        uint256 afterOut = IERC20(output).balanceOf(address(this));
        if (afterIn > beforeIn || afterOut < beforeOut) revert BadCallback();
        paid = beforeIn - afterIn;
        if (paid > amount) revert BadCallback();
        received = afterOut - beforeOut;
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata) external {
        if (msg.sender != _expectedCallback || _v4) revert BadCallback();
        if (amount0 <= 0 && amount1 <= 0) return;
        (int256 input, int256 output) = _zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (input <= 0 || output > 0) revert BadCallback();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amount = uint256(input);
        _spend(amount);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != _expectedCallback || !_v4 || _remainingInput == 0) revert BadCallback();
        PoolKey memory key = abi.decode(data, (PoolKey));
        bool zeroForOne = _zeroForOne;
        (address input, address output) =
            zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        if (input != _inputToken) revert BadCallback();
        IV4Manager manager = IV4Manager(msg.sender);
        IV4Manager.SwapParams memory params =
            IV4Manager.SwapParams(zeroForOne, -_remainingInput.toInt256(), _priceLimit(zeroForOne));
        int256 packed = manager.swap(key, params, "");
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 delta0 = int128(packed >> 128);
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 delta1 = int128(packed);
        (int256 deltaIn, int256 deltaOut) = zeroForOne ? (delta0, delta1) : (delta1, delta0);
        if (deltaIn > 0 || deltaOut < 0) revert BadCallback();
        if (deltaIn < 0) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 amount = uint256(-deltaIn);
            manager.sync(input);
            _spend(amount);
            if (manager.settle() != amount) revert BadCallback();
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        if (deltaOut > 0) manager.take(output, address(this), uint256(deltaOut));
        return "";
    }

    function _spend(uint256 amount) private {
        if (amount > _remainingInput) revert BadCallback();
        _remainingInput -= amount;
        IERC20(_inputToken).safeTransfer(msg.sender, amount);
    }

    function _priceLimit(bool zeroForOne) private pure returns (uint160) {
        return zeroForOne ? LOW_PRICE : HIGH_PRICE;
    }
}
