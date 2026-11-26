// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

enum Venue { UNI_V3, METADEX_CL, UNI_V4 }

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct PoolInfo {
    address stock;
    Venue venue;
    address pool;
    PoolKey key;
}

struct Rules {
    uint256 maxDailyLossUsdg;
    uint256 maxPerTradeUsdg;
    uint256 maxOpenCostBasisUsdg;
    uint32 maxConsecutiveLosses;
    uint32 maxTradesPerSession;
    uint32 cooldownSec;
    uint32 maxFeedAgeSec;
    uint16 maxSlippageBps;
    bool requireLiveFeed;
    bool blockOutsideMintWindow;
}

interface IStock {
    function paused() external view returns (bool);
    function oraclePaused() external view returns (bool);
}

interface IRegistry {
    function isBlocked(address account) external view returns (bool);
}

interface IFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IV3Pool {
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function tickSpacing() external view returns (int24);
    function swap(address recipient, bool zeroForOne, int256 amount, uint160 limit, bytes calldata data)
        external returns (int256, int256);
}

interface IV3Factory {
    function getPool(address token0, address token1, uint24 fee) external view returns (address);
}

interface IMetaFactory {
    function isPool(address pool) external view returns (bool);
    function getPool(address token0, address token1, int24 spacing) external view returns (address);
}

interface IV4Manager {
    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }
    function extsload(bytes32 slot) external view returns (bytes32);
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey calldata key, SwapParams calldata params, bytes calldata data) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IBurnable {
    function burn(uint256 amount) external;
}
