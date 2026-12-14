// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

/**
 * @dev Test double for ReaktorMigrator. Lets the graduation HANDOFF be tested
 *      without a live Uniswap v4 PoolManager. The real v4 seeding/locking path
 *      still needs a fork run — see HANDOVER "Not yet verified".
 */
interface IERC20Pull {
    function transferFrom(address f, address t, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

contract MockMigrator {
    bool public shouldRevert;
    uint256 public receivedEth;
    address public lastToken;
    uint256 public lastTokenAmount;

    /**
     * CO5 C1 — the factory now proves the migrator/locker pairing and the
     * hook agreement before accepting a migrator. This mock is its OWN locker
     * and its own pairing, so `locker().migrator() == this` holds trivially and
     * every existing test that does `new MockMigrator()` keeps working
     * unchanged. `hook` defaults to address(0), which matches the zero hook
     * these tests wire, so the agreement check is satisfied too.
     */
    function locker() external view returns (address) {
        return address(this);
    }

    function migrator() external view returns (address) {
        return address(this);
    }

    address public hook;

    function setHook(address h) external {
        hook = h;
    }

    function setShouldRevert(bool v) external {
        shouldRevert = v;
    }

    function migrate(address token, uint256 tokenAmount) external payable {
        require(!shouldRevert, "mock: forced failure");

        // Actually PULL the LP reserve, exactly as the real migrator does. This
        // is what proves the curve granted the allowance — without it the real
        // graduation would revert and every token would strand.
        address curve = msg.sender;
        require(
            IERC20Pull(token).transferFrom(curve, address(this), tokenAmount),
            "mock: transferFrom failed (missing approval?)"
        );

        receivedEth += msg.value;
        lastToken = token;
        lastTokenAmount = tokenAmount;
    }

    receive() external payable { }
}
