// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

// A local market with finite balances and a fixed price on each side.
// Only the surroundings of the account are synthetic.
contract Token {
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public paused;
    bool public oraclePaused;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(uint8 places, uint256 supply) {
        decimals = places;
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function flags(bool pause, bool oracle) external {
        paused = pause;
        oraclePaused = oracle;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        require(to != address(0) && !paused);
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function burn(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        emit Transfer(msg.sender, address(0), amount);
    }
}

contract Feed {
    uint8 public constant decimals = 8;
    int256 public price = 100e8;
    uint256 public age;

    function set(int256 next, uint256 secondsOld) external {
        price = next;
        age = secondsOld;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, price, block.timestamp - age, block.timestamp - age, 1);
    }
}

contract Directory {
    mapping(address => bool) public isBlocked;
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function blockAccount(address account) external { isBlocked[account] = true; }

    function register(Pool pool) external {
        getPool[pool.token0()][pool.token1()][pool.fee()] = address(pool);
    }
}

interface Settlement {
    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external;
}

contract Pool {
    address public token0;
    address public token1;
    address public factory;
    address public usdg;
    uint24 public constant fee = 3000;
    uint256 public ask = 100e6;
    uint256 public bid = 100e6;

    constructor(address cash, address stock, address directory) {
        (token0, token1) = cash < stock ? (cash, stock) : (stock, cash);
        factory = directory;
        usdg = cash;
    }

    function quote(uint256 buy, uint256 sell) external {
        require(buy != 0 && sell != 0);
        ask = buy;
        bid = sell;
    }

    function swap(address recipient, bool zeroForOne, int256 amount, uint160, bytes calldata)
        external returns (int256 a, int256 b)
    {
        require(amount > 0);
        (address input, address output) = zeroForOne ? (token0, token1) : (token1, token0);
        uint256 out = input == usdg ? uint256(amount) * 1e18 / ask : uint256(amount) * bid / 1e18;
        require(out <= uint256(type(int256).max));
        (a, b) = zeroForOne ? (amount, -int256(out)) : (-int256(out), amount);
        uint256 beforeIn = Token(input).balanceOf(address(this));
        Token(output).transfer(recipient, out);
        Settlement(msg.sender).uniswapV3SwapCallback(a, b, "");
        require(Token(input).balanceOf(address(this)) == beforeIn + uint256(amount));
    }
}
