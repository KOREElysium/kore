// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/// @title KORE locks: fixed-rate kUSD
/// @notice Lock kUSD for a fixed term and earn a fixed rate, paid in USDC.
///
///         The rate is only ever offered against money already in this contract. When you lock,
///         your whole reward for the term is set aside from the reward pool in the same
///         transaction. If the pool cannot cover it, the lock is refused. So a lock that exists
///         is a lock whose reward is already here.
///
///         The reward pool is simply the USDC this contract holds beyond what it owes. Anyone can
///         add to it by sending USDC to this address. Nobody can take it out: there is no owner,
///         no pause, no upgrade, and the only outflows are rewards to lockers and kUSD back to
///         the people who locked it.
contract KoreLock {
    uint256 public constant YEAR = 365 days;
    uint256 public constant MIN_LOCK = 1_000_000; // 1 kUSD (6 decimals)

    address public immutable kusd;
    address public immutable usdc;

    struct Tier {
        uint64 duration; // seconds
        uint32 aprBps;   // yearly rate in basis points
    }

    struct Position {
        address owner;
        uint64 start;
        uint64 end;
        uint128 amount;   // kUSD locked
        uint128 reward;   // USDC set aside for the whole term
        uint128 claimed;  // USDC already paid
        bool closed;      // kUSD returned
    }

    Tier[] public tiers;
    Position[] public positions;
    mapping(address => uint256[]) private _ids;

    /// @notice USDC set aside for open positions and not yet paid.
    uint256 public owed;
    uint256 public totalLocked;
    uint256 public totalPaid;

    uint256 private _lock = 1;

    event Locked(address indexed owner, uint256 indexed id, uint256 tier, uint256 amount, uint256 reward, uint256 end);
    event Claimed(address indexed owner, uint256 indexed id, uint256 amount);
    event Unlocked(address indexed owner, uint256 indexed id, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "lock: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address kusd_, address usdc_, uint64[] memory durations, uint32[] memory aprBps) {
        require(kusd_.code.length > 0 && usdc_.code.length > 0 && kusd_ != usdc_, "lock: bad token");
        require(durations.length > 0 && durations.length <= 8 && durations.length == aprBps.length, "lock: bad tiers");
        kusd = kusd_;
        usdc = usdc_;
        for (uint256 i = 0; i < durations.length; i++) {
            require(durations[i] >= 1 days && durations[i] <= 4 * YEAR && aprBps[i] > 0 && aprBps[i] <= 10_000, "lock: bad tier");
            tiers.push(Tier(durations[i], aprBps[i]));
        }
    }

    // ------------------------------------------------------------------ actions

    /// @notice Lock `amount` kUSD (approve first) for the term of `tier`.
    ///         Reverts if the reward pool cannot cover the whole reward.
    function lock(uint256 amount, uint256 tier) external nonReentrant returns (uint256 id) {
        require(tier < tiers.length, "lock: unknown tier");
        require(amount >= MIN_LOCK && amount <= type(uint128).max, "lock: amount too small");
        Tier memory t = tiers[tier];
        uint256 reward = rewardFor(amount, tier);
        require(reward > 0, "lock: amount too small");
        require(reward <= available(), "lock: reward pool cannot cover this lock");

        owed += reward;
        totalLocked += amount;
        id = positions.length;
        positions.push(Position(msg.sender, uint64(block.timestamp), uint64(block.timestamp) + t.duration, uint128(amount), uint128(reward), 0, false));
        _ids[msg.sender].push(id);
        _call(kusd, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        emit Locked(msg.sender, id, tier, amount, reward, block.timestamp + t.duration);
    }

    /// @notice Collect the USDC a position has earned so far. Callable at any time.
    function claim(uint256 id) public nonReentrant returns (uint256 amount) {
        Position storage p = positions[id];
        require(p.owner == msg.sender, "lock: not your position");
        amount = _pay(p, id);
    }

    /// @notice After the term ends: take the kUSD back, with any USDC not yet claimed.
    function unlock(uint256 id) external nonReentrant {
        Position storage p = positions[id];
        require(p.owner == msg.sender, "lock: not your position");
        require(!p.closed, "lock: already unlocked");
        require(block.timestamp >= p.end, "lock: still locked");
        _pay(p, id);
        p.closed = true;
        totalLocked -= p.amount;
        _call(kusd, abi.encodeWithSelector(0xa9059cbb, msg.sender, uint256(p.amount))); // transfer
        emit Unlocked(msg.sender, id, p.amount);
    }

    // -------------------------------------------------------------------- views

    /// @notice USDC in the reward pool that is not yet promised to anyone.
    function available() public view returns (uint256) {
        uint256 bal = IERC20Bal(usdc).balanceOf(address(this));
        return bal > owed ? bal - owed : 0;
    }

    /// @notice The reward, in USDC, for locking `amount` kUSD in `tier`.
    function rewardFor(uint256 amount, uint256 tier) public view returns (uint256) {
        Tier memory t = tiers[tier];
        return (amount * t.aprBps * t.duration) / (10_000 * YEAR);
    }

    /// @notice The largest lock `tier` can accept right now.
    function capacity(uint256 tier) external view returns (uint256) {
        Tier memory t = tiers[tier];
        return (available() * 10_000 * YEAR) / (uint256(t.aprBps) * t.duration);
    }

    /// @notice USDC a position has earned and not yet claimed.
    function claimable(uint256 id) public view returns (uint256) {
        Position storage p = positions[id];
        return _earned(p) - p.claimed;
    }

    function tierCount() external view returns (uint256) {
        return tiers.length;
    }

    function positionCount() external view returns (uint256) {
        return positions.length;
    }

    function positionsOf(address owner) external view returns (uint256[] memory) {
        return _ids[owner];
    }

    // ----------------------------------------------------------------- internal

    function _earned(Position storage p) private view returns (uint256) {
        if (block.timestamp >= p.end) return p.reward;
        return (uint256(p.reward) * (block.timestamp - p.start)) / (p.end - p.start);
    }

    function _pay(Position storage p, uint256 id) private returns (uint256 amount) {
        amount = _earned(p) - p.claimed;
        if (amount == 0) return 0;
        p.claimed += uint128(amount);
        owed -= amount;
        totalPaid += amount;
        _call(usdc, abi.encodeWithSelector(0xa9059cbb, p.owner, amount)); // transfer
        emit Claimed(p.owner, id, amount);
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "lock: token call failed");
    }
}
