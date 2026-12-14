// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

/**
 * @title  FakeSafe
 * @notice The two Safe{Wallet} views `deploy-mainnet.ts` preflight calls, and
 *         nothing else. FORK TESTS ONLY.
 *
 * @dev    CO8 §6.1: "Inject fake Safe-like contracts that implement
 *         getThreshold/getOwners for the fork only, and never in non-test
 *         code."
 *
 *         Never deploy this to a live network. It is not a multisig and it
 *         cannot sign anything — it answers two view calls so the preflight's
 *         Safe checks can be exercised on a fork, where no real Safe exists at
 *         any address we control. It holds no funds, has no owner logic, no
 *         threshold enforcement and no `execTransaction`.
 *
 *         It lives in `contracts/mocks/` alongside `TestSwapRouter.sol` for the
 *         same reason: that directory is excluded from the gas report, is never
 *         referenced by any deploy or ops script, and exists so that test-only
 *         contracts are obviously test-only. The 19 production contracts are
 *         frozen (CO8 ground rule 2) and none of them is touched by this file.
 *
 *         THE TIMELOCK REALLY IS HANDED TO THIS ADDRESS during a fork run,
 *         which is the point: the deploy's ownership step, its renounce step
 *         and its §4.4 assertions all run against a contract that behaves like
 *         a Safe to the only interface they use.
 */
contract FakeSafe {
    address[] private _owners;
    uint256 private _threshold;

    constructor(address[] memory owners_, uint256 threshold_) {
        _owners = owners_;
        _threshold = threshold_;
    }

    function getThreshold() external view returns (uint256) {
        return _threshold;
    }

    function getOwners() external view returns (address[] memory) {
        return _owners;
    }
}
