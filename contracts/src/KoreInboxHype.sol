// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IHypePool {
    function kusd() external view returns (address); // the pool's token: wrapped HYPE for the HYPE pool
    function deposit(uint256 denom, uint256 px, uint256 py) external returns (uint256 ringId, uint256 index);
}

interface IWrappedHype {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @title KORE inbox for HYPE: pay a reusable private address in native HYPE
/// @notice The same idea as KoreInbox, for the HYPE pool. The sender attaches native HYPE; the
///         contract wraps it and seals it in the shielded HYPE pool under one-time keys that only
///         the owner of the KORE address can recognise or spend, and records the sender's random
///         point so the owner's wallet can find the payment.
///
///         One KORE address works for both inboxes. Two payments to it share nothing on-chain.
///
///         No owner, no pause, no upgrade. It keeps nothing between calls: the HYPE it receives
///         is sealed in the pool before the call returns, or the whole call reverts.
contract KoreInboxHype {
    uint256 public constant MAX_NOTES = 32;

    address public immutable whype;
    IHypePool public immutable pool;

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

    constructor(address pool_) {
        require(pool_.code.length > 0, "inbox: not a contract");
        pool = IHypePool(pool_);
        whype = pool.kusd();
        require(whype.code.length > 0, "inbox: pool has no token");
        // The inbox only ever holds funds inside a call, so a standing approval exposes nothing.
        require(IWrappedHype(whype).approve(pool_, type(uint256).max), "inbox: approve failed");
    }

    /// @notice Attach native HYPE equal to the sum of `denoms` and seal it for an address.
    /// @param denoms  the size of each note; every value must be a HYPE pool denomination
    /// @param xs, ys  the one-time key of each note, derived by the sender from the address
    /// @param rx, ry  the sender's random point for this payment
    function send(uint256[] calldata denoms, uint256[] calldata xs, uint256[] calldata ys, uint256 rx, uint256 ry)
        external
        payable
        nonReentrant
        returns (uint256 id)
    {
        uint256 n = denoms.length;
        require(n > 0 && n <= MAX_NOTES, "inbox: 1 to 32 notes");
        require(xs.length == n && ys.length == n, "inbox: length mismatch");
        require(rx != 0 && ry != 0, "inbox: missing random point");
        uint256 total;
        for (uint256 i = 0; i < n; i++) total += denoms[i];
        require(msg.value == total, "inbox: attach exactly the amount sent");

        IWrappedHype(whype).deposit{value: total}();
        for (uint256 i = 0; i < n; i++) pool.deposit(denoms[i], xs[i], ys[i]);

        id = _payments.length;
        _payments.push(Payment(rx, ry, xs[0], uint32(n), uint64(block.timestamp)));
        totalNotes += n;
        totalValue += total;
        emit Sent(id, rx, ry, n, total);
    }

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
}
