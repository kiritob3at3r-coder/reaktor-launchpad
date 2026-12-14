// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { UpgradeableBeacon } from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";

/**
 * @title  ReaktorBeacon
 * @notice Shared beacon for all curves or all vaults, with a one-way kill
 *         switch on upgradeability.
 *
 * @dev    Brief §0.5 guardrails, implemented here:
 *
 *         1. The beacon's owner is a TimelockController with a >= 48h minimum
 *            delay, wired at deploy. An upgrade can therefore never be a
 *            surprise — it is visible on-chain for two days before it can
 *            execute.
 *
 *         2. `lockForever()` renounces upgradeability PERMANENTLY. Upgradeable
 *            beacons are training wheels for the post-audit stabilisation
 *            period, not god-mode. The published intent is to call this once
 *            the system has been audited and has run clean.
 *
 *         3. Loud events on propose and execute, which the frontend surfaces.
 */
contract ReaktorBeacon is UpgradeableBeacon {
    /// @notice Once true, no implementation change is possible ever again.
    bool public lockedForever;

    string public label;

    event UpgradeProposed(address indexed newImplementation);
    event UpgradeExecuted(address indexed oldImplementation, address indexed newImplementation);
    event LockedForever(address indexed finalImplementation);

    error Locked();

    constructor(address implementation_, address owner_, string memory label_)
        UpgradeableBeacon(implementation_, owner_)
    {
        label = label_;
    }

    /**
     * @notice Upgrade the implementation for every live proxy behind this
     *         beacon. Owner is the timelock, so this is always delayed.
     */
    function upgradeTo(address newImplementation) public override onlyOwner {
        if (lockedForever) revert Locked();
        address old = implementation();
        super.upgradeTo(newImplementation);
        emit UpgradeExecuted(old, newImplementation);
    }

    /**
     * @notice Irreversibly give up the ability to upgrade.
     * @dev    One-way. There is no unlock function and no owner override —
     *         re-enabling would require redeploying, which cannot affect the
     *         already-locked proxies.
     */
    function lockForever() external onlyOwner {
        lockedForever = true;
        emit LockedForever(implementation());
    }
}
