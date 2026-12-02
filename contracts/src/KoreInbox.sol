// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IInboxVault {
    function usdc() external view returns (address);
    function kusd() external view returns (address);
    function mint(uint256 amount, address to) external returns (uint256);
}

interface IInboxPool {
    function kusd() external view returns (address);
    function deposit(uint256 denom, uint256 px, uint256 py) external returns (uint256 ringId, uint256 index);
}

interface IInboxToken {
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/// @title KORE inbox: pay a reusable private address
/// @notice A KORE address is one public key that its owner can post anywhere and reuse forever.
///         To pay it, the sender picks a random number, combines it with the address and gets a
///         set of one-time keys that only the owner of the address can recognise or spend. This
///         contract seals the payment in the shielded pool under those one-time keys and records
///         the sender's random point, so the owner's wallet can find the payment later.
///
///         On-chain, two payments to the same address share nothing: different keys, different
///         random points. The contract never learns the address that was paid.
///
///         No owner, no pause, no upgrade. It keeps nothing between calls: whatever it pulls from
///         the sender is sealed in the pool before the call returns, or the whole call reverts.
contract KoreInbox {
    uint256 public constant MAX_NOTES = 32;

    address public immutable usdc;
    address public immutable kusd;
    IInboxVault public immutable vault;
    IInboxPool public immutable pool;

    struct Payment {
        uint256 rx;    // the sender's one-time random point
        uint256 ry;
        uint256 px0;   // x of the first one-time key, so a wallet can recognise its payments quickly
        uint32 notes;  // how many notes the payment was sealed as
        uint64 at;
    }

    Payment[] private _payments;
    uint256 public totalNotes;
    uint256 public totalValue;

    uint256 private _lock = 1;

    event Sent(uint256 indexed id, uint256 rx, uint256 ry, uint256 notes, uint256 value);

    modifier nonReentrant() {
        require(_lock == 1, "inbox: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address vault_, address pool_) {
        require(vault_.code.length > 0 && pool_.code.length > 0, "inbox: not a contract");
        vault = IInboxVault(vault_);
        pool = IInboxPool(pool_);
        usdc = vault.usdc();
        kusd = vault.kusd();
        require(pool.kusd() == kusd, "inbox: pool is not the kUSD pool");
        // The inbox only ever holds funds inside a call, so standing approvals expose nothing.
        _call(usdc, abi.encodeWithSelector(0x095ea7b3, vault_, type(uint256).max)); // approve
        require(IInboxToken(kusd).approve(pool_, type(uint256).max), "inbox: approve failed");
    }

    /// @notice Pull USDC (approve this contract first), mint kUSD 1:1 and seal it for an address.
    /// @param denoms  the size of each note; every value must be a pool denomination
    /// @param xs, ys  the one-time key of each note, derived by the sender from the address
    /// @param rx, ry  the sender's random point for this payment
    function sendFromUsdc(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys, uint256 rx, uint256 ry)
        external
        nonReentrant
        returns (uint256 id)
    {
        uint256 total = _total(denoms, xs, ys);
        _call(usdc, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), total)); // transferFrom
        require(vault.mint(total, address(this)) == total, "inbox: short mint");
        id = _seal(denoms, xs, ys, rx, ry, total);
    }

    /// @notice Pull kUSD (approve this contract first) and seal it for an address.
    function sendFromKusd(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys, uint256 rx, uint256 ry)
        external
        nonReentrant
        returns (uint256 id)
    {
        uint256 total = _total(denoms, xs, ys);
        require(IInboxToken(kusd).transferFrom(msg.sender, address(this), total), "inbox: kusd transfer failed");
        id = _seal(denoms, xs, ys, rx, ry, total);
    }

    // -------------------------------------------------------------------- views

    function count() external view returns (uint256) {
        return _payments.length;
    }

    /// @notice Up to `n` payments starting at `from`, for wallets looking for their own.
    function page(uint256 from, uint256 n) external view returns (Payment[] memory out) {
        uint256 len = _payments.length;
        if (from >= len) return new Payment[](0);
        uint256 end = from + n > len ? len : from + n;
        out = new Payment[](end - from);
        for (uint256 i = from; i < end; i++) out[i - from] = _payments[i];
    }

    // ----------------------------------------------------------------- internal

    function _total(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys)
        private
        pure
        returns (uint256 total)
    {
        uint256 n = denoms.length;
        require(n > 0 && n <= MAX_NOTES, "inbox: 1 to 32 notes");
        require(xs.length == n && ys.length == n, "inbox: length mismatch");
        for (uint256 i = 0; i < n; i++) total += denoms[i];
    }

    function _seal(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys, uint256 rx, uint256 ry, uint256 total)
        private
        returns (uint256 id)
    {
        require(rx != 0 && ry != 0, "inbox: missing random point");
        uint256 n = denoms.length;
        for (uint256 i = 0; i < n; i++) pool.deposit(denoms[i], xs[i], ys[i]);
        id = _payments.length;
        _payments.push(Payment(rx, ry, xs[0], uint32(n), uint64(block.timestamp)));
        totalNotes += n;
        totalValue += total;
        emit Sent(id, rx, ry, n, total);
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "inbox: token call failed");
    }
}
