// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IKUSD {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title KORE shielded pool
/// @notice Fixed-denomination token pool (one instance for kUSD, one for wrapped HYPE). A deposit adds a one-time public key to a ring.
///         A withdrawal presents a linkable ring signature (LSAG over alt_bn128 G1) made
///         with one of the keys in the ring: it proves the signer owns one deposit in the
///         ring without showing which one. The key image stops a deposit being withdrawn twice.
///
///         The contract has no owner and no function that moves funds other than `withdraw`.
///         The secret key of a deposit is the only thing that can release it.
contract KorePool {
    uint256 internal constant P = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint256 internal constant N = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    uint256 public constant RING_SIZE = 16;
    uint256 public constant TOLL_BPS = 30;

    IKUSD public immutable kusd;
    /// @notice Receives the pool toll in kUSD. Fixed at deployment.
    address public immutable sink;

    struct Ring {
        uint256[] xs;
        uint256[] ys;
        uint256 hx;
        uint256 hy;
    }

    mapping(uint256 => bool) public isDenom;
    uint256[] public denoms;
    mapping(uint256 => uint256) public currentRing;
    mapping(uint256 => mapping(uint256 => Ring)) private _rings;
    /// @notice keccak(px, py) => 1 + (ringId * RING_SIZE + index), with the denomination alongside.
    mapping(bytes32 => uint256) public keySlot;
    mapping(bytes32 => uint256) public keyDenom;
    mapping(bytes32 => bool) public spent;

    uint256 public totalDeposits;
    uint256 public totalWithdrawals;
    uint256 public sealedValue;

    uint256 private _lock = 1;

    event Deposit(uint256 indexed denom, uint256 indexed ringId, uint256 index, uint256 px, uint256 py);
    event Withdraw(
        uint256 indexed denom, uint256 indexed ringId, address indexed to, bytes32 keyImage, address relayer, uint256 fee
    );

    modifier nonReentrant() {
        require(_lock == 1, "pool: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address kusd_, address sink_, uint256[] memory denoms_) {
        require(kusd_.code.length > 0, "pool: kusd is not a contract");
        require(sink_ != address(0), "pool: zero sink");
        kusd = IKUSD(kusd_);
        sink = sink_;
        for (uint256 i = 0; i < denoms_.length; i++) {
            require(denoms_[i] >= 10_000 && !isDenom[denoms_[i]], "pool: bad denomination");
            isDenom[denoms_[i]] = true;
            denoms.push(denoms_[i]);
        }
    }

    // ---------------------------------------------------------------- deposits

    /// @notice Seal `denom` kUSD (approve first) under the public key (px, py).
    ///         Keep the matching secret key: it is the only way to withdraw.
    function deposit(uint256 denom, uint256 px, uint256 py)
        external
        nonReentrant
        returns (uint256 ringId, uint256 index)
    {
        require(isDenom[denom], "pool: unknown denomination");
        require(_onCurve(px, py), "pool: key is not on the curve");
        bytes32 kh = keccak256(abi.encode(px, py));
        require(keySlot[kh] == 0, "pool: key already used");

        ringId = currentRing[denom];
        Ring storage r = _rings[denom][ringId];
        if (r.xs.length == 0) {
            (r.hx, r.hy) = _hashToPoint(keccak256(abi.encode(block.chainid, address(this), denom, ringId)));
        }
        index = r.xs.length;
        r.xs.push(px);
        r.ys.push(py);
        keySlot[kh] = 1 + ringId * RING_SIZE + index;
        keyDenom[kh] = denom;
        if (index + 1 == RING_SIZE) currentRing[denom] = ringId + 1;

        totalDeposits += 1;
        sealedValue += denom;
        require(kusd.transferFrom(msg.sender, address(this), denom), "pool: kusd transfer failed");
        emit Deposit(denom, ringId, index, px, py);
    }

    // ------------------------------------------------------------- withdrawals

    /// @notice Withdraw one deposit from a ring.
    /// @param k        the signature covers the first `k` keys of the ring
    /// @param to       receives the kUSD
    /// @param relayer  receives `fee` for submitting the transaction (zero address for none)
    /// @param c0       ring signature challenge
    /// @param s        ring signature responses, one per key
    /// @param image    the key image (x * H_ring), unique to the deposit being withdrawn
    /// @param memo     extra data covered by the signature; zero for a plain withdrawal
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
    ) external nonReentrant {
        // A withdrawal carrying a memo is an instruction to the receiving contract (the dark pool reads it as
        // an order commitment), so only that contract may execute it. Plain withdrawals use a zero memo.
        if (memo != bytes32(0)) require(msg.sender == to, "pool: memo withdrawals are for the recipient to execute");
        require(isDenom[denom], "pool: unknown denomination");
        require(to != address(0), "pool: zero address");
        Ring storage r = _rings[denom][ringId];
        require(k >= 1 && k <= r.xs.length && s.length == k, "pool: bad ring length");
        require(_onCurve(image[0], image[1]), "pool: bad key image");
        bytes32 ih = keccak256(abi.encode(image[0], image[1]));
        require(!spent[ih], "pool: already withdrawn");

        uint256 toll = (denom * TOLL_BPS) / 10_000;
        require(fee <= denom - toll, "pool: fee too high");
        if (relayer == address(0)) require(fee == 0, "pool: fee without relayer");

        bytes32 m = keccak256(abi.encode(block.chainid, address(this), denom, ringId, k, to, relayer, fee, memo));
        require(_verify(r, k, m, c0, s, image), "pool: invalid ring signature");

        spent[ih] = true;
        totalWithdrawals += 1;
        sealedValue -= denom;

        require(kusd.transfer(to, denom - toll - fee), "pool: kusd transfer failed");
        if (fee > 0) require(kusd.transfer(relayer, fee), "pool: kusd transfer failed");
        if (toll > 0) require(kusd.transfer(sink, toll), "pool: kusd transfer failed");
        emit Withdraw(denom, ringId, to, ih, relayer, fee);
    }

    function _verify(
        Ring storage r,
        uint256 k,
        bytes32 m,
        uint256 c0,
        uint256[] calldata s,
        uint256[2] calldata image
    ) private view returns (bool) {
        if (c0 == 0 || c0 >= N) return false;
        uint256[2] memory h = [r.hx, r.hy];
        uint256 c = c0;
        for (uint256 i = 0; i < k; i++) {
            if (s[i] >= N) return false;
            uint256[2] memory l = _add(_mul([uint256(1), 2], s[i]), _mul([r.xs[i], r.ys[i]], c));
            uint256[2] memory rr = _add(_mul(h, s[i]), _mul([image[0], image[1]], c));
            c = uint256(keccak256(abi.encode(m, l[0], l[1], rr[0], rr[1]))) % N;
        }
        return c == c0;
    }

    // -------------------------------------------------------------------- views

    function ring(uint256 denom, uint256 ringId)
        external
        view
        returns (uint256[] memory xs, uint256[] memory ys, uint256 hx, uint256 hy)
    {
        Ring storage r = _rings[denom][ringId];
        return (r.xs, r.ys, r.hx, r.hy);
    }

    function ringCount(uint256 denom, uint256 ringId) external view returns (uint256) {
        return _rings[denom][ringId].xs.length;
    }

    function allDenoms() external view returns (uint256[] memory) {
        return denoms;
    }

    /// @notice Where a deposit key sits: (found, denom, ringId, index).
    function locate(uint256 px, uint256 py) external view returns (bool, uint256, uint256, uint256) {
        bytes32 kh = keccak256(abi.encode(px, py));
        uint256 slot = keySlot[kh];
        if (slot == 0) return (false, 0, 0, 0);
        return (true, keyDenom[kh], (slot - 1) / RING_SIZE, (slot - 1) % RING_SIZE);
    }

    function isSpent(uint256 ix, uint256 iy) external view returns (bool) {
        return spent[keccak256(abi.encode(ix, iy))];
    }

    // --------------------------------------------------------------- curve math

    function _onCurve(uint256 x, uint256 y) private pure returns (bool) {
        if (x >= P || y >= P || (x == 0 && y == 0)) return false;
        return mulmod(y, y, P) == addmod(mulmod(mulmod(x, x, P), x, P), 3, P);
    }

    function _hashToPoint(bytes32 seed) private view returns (uint256 x, uint256 y) {
        x = uint256(seed) % P;
        while (true) {
            uint256 y2 = addmod(mulmod(mulmod(x, x, P), x, P), 3, P);
            y = _modexp(y2, (P + 1) / 4);
            if (y != 0 && mulmod(y, y, P) == y2) return (x, y);
            x = addmod(x, 1, P);
        }
    }

    function _mul(uint256[2] memory p, uint256 k) private view returns (uint256[2] memory o) {
        uint256[3] memory i = [p[0], p[1], k];
        bool ok;
        assembly {
            ok := staticcall(gas(), 7, i, 0x60, o, 0x40)
        }
        require(ok, "pool: ecmul failed");
    }

    function _add(uint256[2] memory a, uint256[2] memory b) private view returns (uint256[2] memory o) {
        uint256[4] memory i = [a[0], a[1], b[0], b[1]];
        bool ok;
        assembly {
            ok := staticcall(gas(), 6, i, 0x80, o, 0x40)
        }
        require(ok, "pool: ecadd failed");
    }

    function _modexp(uint256 b, uint256 e) private view returns (uint256 o) {
        uint256[6] memory i = [uint256(32), 32, 32, b, e, P];
        uint256[1] memory out;
        bool ok;
        assembly {
            ok := staticcall(gas(), 5, i, 0xc0, out, 0x20)
        }
        require(ok, "pool: modexp failed");
        o = out[0];
    }
}
