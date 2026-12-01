// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IKorePool {
    function withdraw(
        uint256 denom,
        uint256 ringId,
        uint256 k,
        address to,
        address relayer,
        uint256 fee,
        uint256 c0,
        uint256[] calldata s,
        uint256[2] calldata image,
        bytes32 memo
    ) external;
}

interface IToken {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// @title KORE dark pool
/// @notice A sealed-bid batch auction between kUSD and wrapped HYPE, funded from the shielded pools.
///
///         1. Place. An order is funded by a sealed note: the pool's ring signature proves the funds come
///            from one deposit in a ring without showing which. The order carries only a hash of its
///            limit price and recipient. Orders placed in batch `b` (one batch per `period` seconds)
///            are sealed until the batch ends.
///         2. Reveal. During batch `b + 1` each trader opens their hash.
///         3. Settle. From batch `b + 2` anyone can call `settle`. The contract computes one clearing
///            price from the revealed limits and every filled order trades at that price.
///         4. Pay out. Proceeds and any unfilled remainder go to the recipient named in the order.
///
///         There is no owner, no operator, no price feed and no fee switch. An order that is not
///         revealed in its window can only be reclaimed by its owner, less a 1% penalty.
contract KoreDark {
    uint256 public constant MAX_PER_SIDE = 24;
    uint256 public constant LATE_PENALTY_BPS = 100;
    uint256 internal constant ONE = 1e18;

    IKorePool public immutable usdPool;
    IKorePool public immutable hypePool;
    address public immutable usd;
    address public immutable hype;
    address public immutable sink;
    uint256 public immutable period;

    struct Order {
        uint64 batch;
        bool buy; // buy = pays kUSD, receives HYPE
        bool revealed;
        bool closed;
        address recipient;
        uint128 amount; // kUSD (6 dp) for a buy, HYPE wei for a sell
        uint128 limit; // kUSD base units per 1 HYPE (1e18 wei)
        bytes32 commitment;
    }

    struct Batch {
        bool settled;
        uint32 buys;
        uint32 sells;
        uint128 price; // clearing price, 0 = no trade
        uint128 demand; // kUSD offered by buys at or above the price
        uint128 supply; // HYPE offered by sells at or below the price
        uint128 usdLeft; // kUSD paid by filled buys, not yet paid to sellers
        uint128 hypeLeft; // HYPE given by filled sells, not yet paid to buyers
        uint256[] ids;
    }

    Order[] public orders;
    mapping(uint256 => Batch) private _batches;
    uint256 public totalVolumeUsd;
    uint256 public lastPrice;
    uint256 public lastSettledBatch;

    uint256 private _lock = 1;

    event Placed(uint256 indexed id, uint256 indexed batch, bool buy, uint256 amount, bytes32 commitment);
    event Revealed(uint256 indexed id, uint256 limit, address recipient);
    event Settled(uint256 indexed batch, uint256 price, uint256 volumeUsd, uint256 volumeHype);
    event Paid(uint256 indexed id, address indexed recipient, uint256 usdOut, uint256 hypeOut);
    event Reclaimed(uint256 indexed id, address indexed recipient, uint256 amount, uint256 penalty);

    modifier nonReentrant() {
        require(_lock == 1, "dark: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address usdPool_, address hypePool_, address usd_, address hype_, address sink_, uint256 period_) {
        require(usdPool_.code.length > 0 && hypePool_.code.length > 0, "dark: pool is not a contract");
        require(usd_.code.length > 0 && hype_.code.length > 0, "dark: token is not a contract");
        require(sink_ != address(0), "dark: zero sink");
        require(period_ >= 10, "dark: period too short");
        usdPool = IKorePool(usdPool_);
        hypePool = IKorePool(hypePool_);
        usd = usd_;
        hype = hype_;
        sink = sink_;
        period = period_;
    }

    function currentBatch() public view returns (uint256) {
        return block.timestamp / period;
    }

    /// @notice The hash an order is sealed under.
    function commitmentOf(uint256 limit, address recipient, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(limit, recipient, salt));
    }

    // ------------------------------------------------------------------- place

    /// @notice Place a sealed order funded by one shielded deposit.
    /// @dev The pool checks the ring signature. The signature covers `commitment` (as the pool's memo),
    ///      this contract as recipient, the relayer and the fee, so nobody can attach the funds to
    ///      a different order.
    function place(
        bool buy,
        uint256 denom,
        uint256 ringId,
        uint256 k,
        address relayer,
        uint256 fee,
        uint256 c0,
        uint256[] calldata s,
        uint256[2] calldata image,
        bytes32 commitment
    ) external nonReentrant returns (uint256 id) {
        require(commitment != bytes32(0), "dark: empty commitment");
        uint256 b = currentBatch();
        Batch storage B = _batches[b];
        if (buy) {
            require(B.buys < MAX_PER_SIDE, "dark: batch is full on the buy side");
            B.buys += 1;
        } else {
            require(B.sells < MAX_PER_SIDE, "dark: batch is full on the sell side");
            B.sells += 1;
        }
        address token = buy ? usd : hype;
        uint256 before = IToken(token).balanceOf(address(this));
        (buy ? usdPool : hypePool).withdraw(denom, ringId, k, address(this), relayer, fee, c0, s, image, commitment);
        uint256 amount = IToken(token).balanceOf(address(this)) - before;
        require(amount > 0 && amount <= type(uint128).max, "dark: nothing received");

        id = orders.length;
        orders.push(Order(uint64(b), buy, false, false, address(0), uint128(amount), 0, commitment));
        B.ids.push(id);
        emit Placed(id, b, buy, amount, commitment);
    }

    // ------------------------------------------------------------------ reveal

    /// @notice Open a sealed order. Only possible during the batch after the one it was placed in.
    function reveal(uint256 id, uint256 limit, address recipient, bytes32 salt) external {
        Order storage o = orders[id];
        require(currentBatch() == uint256(o.batch) + 1, "dark: outside the reveal window");
        require(!o.revealed, "dark: already revealed");
        require(limit > 0 && limit <= type(uint128).max && recipient != address(0), "dark: bad order");
        require(commitmentOf(limit, recipient, salt) == o.commitment, "dark: does not match the commitment");
        o.revealed = true;
        o.limit = uint128(limit);
        o.recipient = recipient;
        emit Revealed(id, limit, recipient);
    }

    // ------------------------------------------------------------------ settle

    /// @notice Compute the clearing price of a batch. Callable by anyone once its reveal window is over.
    /// @dev The price is the one that trades the most HYPE among the revealed limits. If several limits
    ///      tie, the price is the midpoint of the lowest and highest of them. Fills on the long side are
    ///      pro rata.
    function settle(uint256 b) external nonReentrant {
        require(currentBatch() >= b + 2, "dark: reveal window still open");
        Batch storage B = _batches[b];
        require(!B.settled, "dark: already settled");
        B.settled = true;

        uint256 n = B.ids.length;
        uint256[] memory lim = new uint256[](n);
        uint256[] memory amt = new uint256[](n);
        bool[] memory isBuy = new bool[](n);
        uint256 m;
        for (uint256 i = 0; i < n; i++) {
            Order storage o = orders[B.ids[i]];
            if (!o.revealed) continue;
            lim[m] = o.limit;
            amt[m] = o.amount;
            isBuy[m] = o.buy;
            m++;
        }

        uint256 best;
        uint256 lo;
        uint256 hi;
        for (uint256 i = 0; i < m; i++) {
            (uint256 d, uint256 sp) = _depth(lim, amt, isBuy, m, lim[i]);
            uint256 dh = (d * ONE) / lim[i]; // demand expressed in HYPE at this price
            uint256 ex = dh < sp ? dh : sp;
            if (ex > best) {
                best = ex;
                lo = lim[i];
                hi = lim[i];
            } else if (ex == best && best > 0) {
                if (lim[i] < lo) lo = lim[i];
                if (lim[i] > hi) hi = lim[i];
            }
        }

        uint256 usdTotal;
        uint256 hypeTotal;
        if (best > 0) {
            uint256 p = (lo + hi) / 2;
            (uint256 d, uint256 sp) = _depth(lim, amt, isBuy, m, p);
            uint256 sv = (sp * p) / ONE;
            if (d > 0 && sv > 0) {
                for (uint256 i = 0; i < m; i++) {
                    if (isBuy[i] && lim[i] >= p) usdTotal += d <= sv ? amt[i] : (amt[i] * sv) / d;
                    if (!isBuy[i] && lim[i] <= p) hypeTotal += sv <= d ? amt[i] : (amt[i] * d) / sv;
                }
                B.price = uint128(p);
                B.demand = uint128(d);
                B.supply = uint128(sp);
                B.usdLeft = uint128(usdTotal);
                B.hypeLeft = uint128(hypeTotal);
                totalVolumeUsd += usdTotal;
                lastPrice = p;
            }
        }
        lastSettledBatch = b;
        emit Settled(b, B.price, usdTotal, hypeTotal);
    }

    function _depth(uint256[] memory lim, uint256[] memory amt, bool[] memory isBuy, uint256 m, uint256 p)
        private
        pure
        returns (uint256 d, uint256 sp)
    {
        for (uint256 j = 0; j < m; j++) {
            if (isBuy[j]) {
                if (lim[j] >= p) d += amt[j];
            } else {
                if (lim[j] <= p) sp += amt[j];
            }
        }
    }

    // ------------------------------------------------------------------ payout

    /// @notice Pay a revealed order's proceeds and remainder to its recipient. Callable by anyone.
    function payout(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        Batch storage B = _batches[o.batch];
        require(B.settled, "dark: batch not settled");
        require(o.revealed, "dark: order was not revealed");
        require(!o.closed, "dark: already paid");
        o.closed = true;

        uint256 p = B.price;
        uint256 amount = o.amount;
        uint256 usdOut;
        uint256 hypeOut;
        if (p == 0 || (o.buy ? o.limit < p : o.limit > p)) {
            if (o.buy) usdOut = amount;
            else hypeOut = amount;
        } else {
            uint256 d = B.demand;
            uint256 sv = (uint256(B.supply) * p) / ONE;
            if (o.buy) {
                uint256 fill = d <= sv ? amount : (amount * sv) / d;
                hypeOut = (fill * ONE) / p;
                if (hypeOut > B.hypeLeft) hypeOut = B.hypeLeft;
                B.hypeLeft -= uint128(hypeOut);
                usdOut = amount - fill;
            } else {
                uint256 fill = sv <= d ? amount : (amount * d) / sv;
                usdOut = (fill * p) / ONE;
                if (usdOut > B.usdLeft) usdOut = B.usdLeft;
                B.usdLeft -= uint128(usdOut);
                hypeOut = amount - fill;
            }
        }
        if (usdOut > 0) require(IToken(usd).transfer(o.recipient, usdOut), "dark: transfer failed");
        if (hypeOut > 0) require(IToken(hype).transfer(o.recipient, hypeOut), "dark: transfer failed");
        emit Paid(id, o.recipient, usdOut, hypeOut);
    }

    /// @notice Take back an order that was never revealed, less the late penalty. Needs the order's secret.
    function reclaim(uint256 id, uint256 limit, address recipient, bytes32 salt) external nonReentrant {
        Order storage o = orders[id];
        require(currentBatch() >= uint256(o.batch) + 2, "dark: reveal it instead");
        require(!o.revealed && !o.closed, "dark: nothing to reclaim");
        require(recipient != address(0) && commitmentOf(limit, recipient, salt) == o.commitment, "dark: does not match the commitment");
        o.closed = true;
        uint256 penalty = (uint256(o.amount) * LATE_PENALTY_BPS) / 10_000;
        address token = o.buy ? usd : hype;
        require(IToken(token).transfer(recipient, o.amount - penalty), "dark: transfer failed");
        if (penalty > 0) require(IToken(token).transfer(sink, penalty), "dark: transfer failed");
        emit Reclaimed(id, recipient, o.amount - penalty, penalty);
    }

    // -------------------------------------------------------------------- views

    function orderCount() external view returns (uint256) {
        return orders.length;
    }

    function batchInfo(uint256 b)
        external
        view
        returns (bool settled, uint256 price, uint256 demand, uint256 supply, uint256 buys, uint256 sells, uint256[] memory ids)
    {
        Batch storage B = _batches[b];
        return (B.settled, B.price, B.demand, B.supply, B.buys, B.sells, B.ids);
    }
}
