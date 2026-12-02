// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IVaultLike {
    function usdc() external view returns (address);
    function kusd() external view returns (address);
    function mint(uint256 amount, address to) external returns (uint256);
}

interface IPoolLike {
    function kusd() external view returns (address);
    function deposit(uint256 denom, uint256 px, uint256 py) external returns (uint256 ringId, uint256 index);
}

interface IERC20Lite {
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/// @title KORE router: many sealed notes in one transaction
/// @notice Takes USDC (or kUSD) from the caller and seals it into the shielded pool as a list of
///         notes, one per public key, in a single call. This is what KORE Payroll uses: one
///         transaction pays a whole list of people, and each of them claims with their own note.
///
///         The contract has no owner and keeps nothing between calls: whatever it pulls from the
///         caller is sealed in the pool before the call returns, or the whole call reverts.
contract KoreRouter {
    uint256 public constant MAX_NOTES = 32;

    address public immutable usdc;
    address public immutable kusd;
    IVaultLike public immutable vault;
    IPoolLike public immutable pool;

    uint256 public totalRuns;
    uint256 public totalNotes;
    uint256 public totalValue;

    uint256 private _lock = 1;

    event Run(address indexed payer, uint256 notes, uint256 value, bool fromUsdc);

    modifier nonReentrant() {
        require(_lock == 1, "router: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address vault_, address pool_) {
        require(vault_.code.length > 0 && pool_.code.length > 0, "router: not a contract");
        vault = IVaultLike(vault_);
        pool = IPoolLike(pool_);
        usdc = vault.usdc();
        kusd = vault.kusd();
        require(pool.kusd() == kusd, "router: pool is not the kUSD pool");
        // The router only ever holds funds inside a call, so standing approvals expose nothing.
        _call(usdc, abi.encodeWithSelector(0x095ea7b3, vault_, type(uint256).max)); // approve
        require(IERC20Lite(kusd).approve(pool_, type(uint256).max), "router: approve failed");
    }

    /// @notice Pull USDC (approve this contract first), mint kUSD 1:1 and seal one note per key.
    /// @param denoms  the size of each note; every value must be a pool denomination
    /// @param xs, ys  the public key of each note
    function payFromUsdc(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys)
        external
        nonReentrant
        returns (uint256 total)
    {
        total = _total(denoms, xs, ys);
        _call(usdc, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), total)); // transferFrom
        require(vault.mint(total, address(this)) == total, "router: short mint");
        _seal(denoms, xs, ys, total, true);
    }

    /// @notice Pull kUSD (approve this contract first) and seal one note per key.
    function payFromKusd(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys)
        external
        nonReentrant
        returns (uint256 total)
    {
        total = _total(denoms, xs, ys);
        require(IERC20Lite(kusd).transferFrom(msg.sender, address(this), total), "router: kusd transfer failed");
        _seal(denoms, xs, ys, total, false);
    }

    function _total(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys)
        private
        pure
        returns (uint256 total)
    {
        uint256 n = denoms.length;
        require(n > 0 && n <= MAX_NOTES, "router: 1 to 32 notes");
        require(xs.length == n && ys.length == n, "router: length mismatch");
        for (uint256 i = 0; i < n; i++) total += denoms[i];
    }

    function _seal(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys, uint256 total, bool fromUsdc)
        private
    {
        uint256 n = denoms.length;
        for (uint256 i = 0; i < n; i++) pool.deposit(denoms[i], xs[i], ys[i]);
        totalRuns += 1;
        totalNotes += n;
        totalValue += total;
        emit Run(msg.sender, n, total, fromUsdc);
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "router: token call failed");
    }
}
