// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title kUSD, the KORE dollar
/// @notice Plain ERC-20 with 6 decimals. Only the vault that created it can mint or burn,
///         and the vault only does so against USDC it holds. There is no owner.
contract KUSD {
    string public constant name = "KORE Dollar";
    string public constant symbol = "kUSD";
    uint8 public constant decimals = 6;

    address public immutable vault;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor() {
        vault = msg.sender;
    }

    modifier onlyVault() {
        require(msg.sender == vault, "kUSD: vault only");
        _;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= value, "kUSD: allowance");
            allowance[from][msg.sender] = a - value;
        }
        _move(from, to, value);
        return true;
    }

    function mint(address to, uint256 value) external onlyVault {
        require(to != address(0), "kUSD: zero address");
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    /// @dev The vault calls this with its own caller as `from`, never anyone else.
    function burn(address from, uint256 value) external onlyVault {
        require(balanceOf[from] >= value, "kUSD: balance");
        balanceOf[from] -= value;
        totalSupply -= value;
        emit Transfer(from, address(0), value);
    }

    function _move(address from, address to, uint256 value) private {
        require(to != address(0), "kUSD: zero address");
        require(balanceOf[from] >= value, "kUSD: balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
