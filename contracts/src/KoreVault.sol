// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {KUSD} from "./KUSD.sol";

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
}

/// @title KORE vault
/// @notice Holds the USDC behind kUSD. Anyone can mint kUSD 1:1 with USDC and anyone
///         holding kUSD can redeem it for USDC, less the redeem toll.
///
///         The contract has no owner, no pause, no upgrade path and no function that
///         moves backing USDC anywhere except to a redeemer. The only other outflow
///         is `sweep`, which can send no more than the surplus above 1:1 backing
///         (accumulated tolls) to the fixed `sink` address.
///
///         Invariant: usdc.balanceOf(vault) >= kusd.totalSupply() at the end of every call.
contract KoreVault {
    address public immutable usdc;
    KUSD public immutable kusd;
    /// @notice Receives swept tolls. Fixed at deployment.
    address public immutable sink;

    uint256 public constant REDEEM_TOLL_BPS = 30;

    uint256 public totalMinted;
    uint256 public totalRedeemed;
    uint256 public totalTolls;
    uint256 public totalSwept;

    uint256 private _lock = 1;

    event Mint(address indexed from, address indexed to, uint256 usdcIn, uint256 kusdOut);
    event Redeem(address indexed from, address indexed to, uint256 kusdIn, uint256 usdcOut, uint256 toll);
    event Sweep(address indexed caller, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "vault: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address usdc_, address sink_) {
        require(usdc_.code.length > 0, "vault: usdc is not a contract");
        require(sink_ != address(0), "vault: zero sink");
        usdc = usdc_;
        sink = sink_;
        kusd = new KUSD();
    }

    /// @notice Deposit `amount` USDC (approve first) and receive the same amount of kUSD at `to`.
    function mint(uint256 amount, address to) external nonReentrant returns (uint256 out) {
        require(amount > 0, "vault: zero amount");
        uint256 before = IERC20Like(usdc).balanceOf(address(this));
        _call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        out = IERC20Like(usdc).balanceOf(address(this)) - before;
        require(out > 0, "vault: nothing received");
        totalMinted += out;
        kusd.mint(to, out);
        emit Mint(msg.sender, to, amount, out);
    }

    /// @notice Burn `amount` kUSD from the caller and send USDC, less the toll, to `to`.
    function redeem(uint256 amount, address to) external nonReentrant returns (uint256 out) {
        require(amount > 0, "vault: zero amount");
        require(to != address(0), "vault: zero address");
        kusd.burn(msg.sender, amount);
        uint256 toll = (amount * REDEEM_TOLL_BPS) / 10_000;
        out = amount - toll;
        totalRedeemed += amount;
        totalTolls += toll;
        _call(abi.encodeWithSelector(0xa9059cbb, to, out)); // transfer
        _check();
        emit Redeem(msg.sender, to, amount, out, toll);
    }

    /// @notice USDC held above 1:1 backing. This is the only amount `sweep` can move.
    function surplus() public view returns (uint256) {
        uint256 bal = IERC20Like(usdc).balanceOf(address(this));
        uint256 owed = kusd.totalSupply();
        return bal > owed ? bal - owed : 0;
    }

    /// @notice USDC held by the vault.
    function reserves() external view returns (uint256) {
        return IERC20Like(usdc).balanceOf(address(this));
    }

    /// @notice Send the surplus to the sink. Callable by anyone; cannot touch backing.
    function sweep() external nonReentrant returns (uint256 amount) {
        amount = surplus();
        require(amount > 0, "vault: no surplus");
        totalSwept += amount;
        _call(abi.encodeWithSelector(0xa9059cbb, sink, amount));
        _check();
        emit Sweep(msg.sender, amount);
    }

    function _check() private view {
        require(IERC20Like(usdc).balanceOf(address(this)) >= kusd.totalSupply(), "vault: under-backed");
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = usdc.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "vault: usdc transfer failed");
    }
}
