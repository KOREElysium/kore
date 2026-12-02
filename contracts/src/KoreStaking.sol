// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
}

/// @title KORE staking
/// @notice Stake $KORE and earn the protocol's tolls. This contract is the toll address of the
///         vault and of both shielded pools, so tolls arrive here as plain token transfers:
///         USDC from the vault, kUSD from the kUSD pool, wrapped HYPE from the HYPE pool. Whatever
///         arrives is split among stakers in proportion to their stake at the moment it is counted.
///
///         There is no owner. Nobody can move a stake except the staker, there is no lock, no
///         pause and no upgrade. Rewards are only ever tokens the contract has actually received.
contract KoreStaking {
    uint256 internal constant PREC = 1e36;
    /// @notice Tolls are counted only while at least this much $KORE is staked. Below it they wait.
    uint256 public constant MIN_STAKED = 1e18;
    uint256 public constant MAX_REWARD_TOKENS = 6;

    address public immutable kore;
    /// @notice May call `init` once, to name the reward tokens. No other power.
    address public immutable setup;

    bool public initialised;
    address[] public rewardTokens;

    uint256 public totalStaked;
    mapping(address => uint256) public staked;

    /// @dev per reward token
    mapping(address => uint256) public accPerShare;
    mapping(address => uint256) public accounted;
    mapping(address => uint256) public totalPaid;
    /// @dev per user, per reward token
    mapping(address => mapping(address => uint256)) private _debt;
    mapping(address => mapping(address => uint256)) private _owed;

    uint256 private _lock = 1;

    event Staked(address indexed user, uint256 amount);
    event Unstaked(address indexed user, uint256 amount);
    event Claimed(address indexed user, address indexed token, uint256 amount);
    event Counted(address indexed token, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "staking: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address kore_) {
        require(kore_.code.length > 0, "staking: KORE is not a contract");
        kore = kore_;
        setup = msg.sender;
    }

    /// @notice Name the reward tokens. Callable once, by the deployer, and never again.
    function init(address[] calldata tokens) external {
        require(msg.sender == setup, "staking: not the deployer");
        require(!initialised, "staking: already set");
        require(tokens.length > 0 && tokens.length <= MAX_REWARD_TOKENS, "staking: 1 to 6 reward tokens");
        for (uint256 i = 0; i < tokens.length; i++) {
            require(tokens[i] != kore && tokens[i].code.length > 0, "staking: bad reward token");
            for (uint256 j = 0; j < i; j++) require(tokens[j] != tokens[i], "staking: duplicate token");
            rewardTokens.push(tokens[i]);
        }
        initialised = true;
    }

    // ------------------------------------------------------------------ actions

    /// @notice Stake $KORE (approve first). Anything you have earned so far is kept for you.
    function stake(uint256 amount) external nonReentrant {
        require(amount > 0, "staking: zero amount");
        _settle(msg.sender);
        uint256 before = IERC20Min(kore).balanceOf(address(this));
        _call(kore, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        uint256 got = IERC20Min(kore).balanceOf(address(this)) - before;
        require(got > 0, "staking: nothing received");
        staked[msg.sender] += got;
        totalStaked += got;
        _resetDebt(msg.sender);
        emit Staked(msg.sender, got);
    }

    /// @notice Take $KORE back. No lock, no fee.
    function unstake(uint256 amount) external nonReentrant {
        require(amount > 0 && amount <= staked[msg.sender], "staking: bad amount");
        _settle(msg.sender);
        staked[msg.sender] -= amount;
        totalStaked -= amount;
        _resetDebt(msg.sender);
        _call(kore, abi.encodeWithSelector(0xa9059cbb, msg.sender, amount)); // transfer
        emit Unstaked(msg.sender, amount);
    }

    /// @notice Collect everything you have earned, in every reward token.
    function claim() external nonReentrant {
        _settle(msg.sender);
        _resetDebt(msg.sender);
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            address t = rewardTokens[i];
            uint256 amt = _owed[msg.sender][t];
            if (amt == 0) continue;
            _owed[msg.sender][t] = 0;
            accounted[t] -= amt;
            totalPaid[t] += amt;
            _call(t, abi.encodeWithSelector(0xa9059cbb, msg.sender, amt));
            emit Claimed(msg.sender, t, amt);
        }
    }

    /// @notice Count tolls that have arrived since the last count. Anyone may call it.
    function harvest() public {
        if (totalStaked < MIN_STAKED) return;
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            address t = rewardTokens[i];
            uint256 bal = IERC20Min(t).balanceOf(address(this));
            uint256 seen = accounted[t];
            if (bal > seen) {
                accPerShare[t] += ((bal - seen) * PREC) / totalStaked;
                accounted[t] = bal;
                emit Counted(t, bal - seen);
            }
        }
    }

    // -------------------------------------------------------------------- views

    function rewardTokenCount() external view returns (uint256) {
        return rewardTokens.length;
    }

    function allRewardTokens() external view returns (address[] memory) {
        return rewardTokens;
    }

    /// @notice What `user` could claim right now, per reward token, including tolls not yet counted.
    function pending(address user) external view returns (address[] memory tokens, uint256[] memory amounts) {
        tokens = rewardTokens;
        amounts = new uint256[](tokens.length);
        for (uint256 i = 0; i < tokens.length; i++) {
            address t = tokens[i];
            uint256 acc = accPerShare[t];
            if (totalStaked >= MIN_STAKED) {
                uint256 bal = IERC20Min(t).balanceOf(address(this));
                if (bal > accounted[t]) acc += ((bal - accounted[t]) * PREC) / totalStaked;
            }
            amounts[i] = _owed[user][t] + (staked[user] * acc) / PREC - _debt[user][t];
        }
    }

    /// @notice Tolls that have arrived but are waiting for stakers (or for the next count).
    function uncounted(address token) external view returns (uint256) {
        uint256 bal = IERC20Min(token).balanceOf(address(this));
        return bal > accounted[token] ? bal - accounted[token] : 0;
    }

    // ----------------------------------------------------------------- internal

    function _settle(address user) private {
        harvest();
        uint256 s = staked[user];
        if (s == 0) return;
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            address t = rewardTokens[i];
            _owed[user][t] += (s * accPerShare[t]) / PREC - _debt[user][t];
        }
    }

    function _resetDebt(address user) private {
        uint256 s = staked[user];
        for (uint256 i = 0; i < rewardTokens.length; i++) {
            address t = rewardTokens[i];
            _debt[user][t] = (s * accPerShare[t]) / PREC;
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "staking: token call failed");
    }
}
