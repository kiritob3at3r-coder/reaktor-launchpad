// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";
import { AccessControlEnumerable } from
    "@openzeppelin/contracts/access/extensions/AccessControlEnumerable.sol";
import { AccessControl, IAccessControl } from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title  ReaktorTimelock
 * @notice Upgrade admin for both beacons (brief §0.5 guardrail 1).
 *
 * @dev    The beacons' owner is THIS contract, and the platform owner is only a
 *         proposer. That means an implementation change for every live curve or
 *         every live vault is visible on-chain for the full delay before it can
 *         execute — an upgrade can never be a surprise.
 *
 *         MIN_DELAY is enforced in the constructor rather than left to the
 *         deployer: 48 hours is a product promise, not a deploy-time option.
 *
 *         ENUMERABLE ROLES (CO6 G-1). OpenZeppelin's TimelockController extends
 *         plain `AccessControl`, which can only answer "does THIS address hold
 *         that role?". That is not enough to state the property the 48h promise
 *         actually rests on, which is a claim about EVERYONE:
 *
 *             getRoleMemberCount(DEFAULT_ADMIN_ROLE) == 0
 *
 *         DEFAULT_ADMIN_ROLE can grant and revoke PROPOSER, EXECUTOR and
 *         CANCELLER instantly, with no delay. While anybody holds it, the
 *         timelock constrains *when* an action happens but not *who* may cause
 *         one — so the delay is only half a guarantee. The deploy renounces it,
 *         and enumerability is what lets that renunciation be VERIFIED, by us
 *         at deploy time and by anyone else forever after, without trusting a
 *         deploy log or having to guess which addresses to ask about.
 *
 *         The cost is a set insertion on grant and a removal on revoke. Roles
 *         are wired once in the constructor and then frozen, so this is paid
 *         at deploy and never again.
 */
contract ReaktorTimelock is TimelockController, AccessControlEnumerable {
    /// @notice 48 hours. Brief §0.5 states this as the minimum, non-negotiable.
    uint256 public constant MIN_DELAY = 48 hours;

    error DelayTooShort(uint256 given, uint256 required);

    constructor(
        uint256 minDelay,
        address[] memory proposers,
        address[] memory executors,
        address admin
    ) TimelockController(minDelay, proposers, executors, admin) {
        if (minDelay < MIN_DELAY) revert DelayTooShort(minDelay, MIN_DELAY);
    }

    /**
     * @dev Both parents define these; the enumerable variant must win so the
     *      member set is actually maintained. `super` walks the C3 chain, so
     *      AccessControlEnumerable's bookkeeping runs and then AccessControl's
     *      storage write happens underneath it.
     */
    function _grantRole(bytes32 role, address account)
        internal
        override(AccessControl, AccessControlEnumerable)
        returns (bool)
    {
        return super._grantRole(role, account);
    }

    function _revokeRole(bytes32 role, address account)
        internal
        override(AccessControl, AccessControlEnumerable)
        returns (bool)
    {
        return super._revokeRole(role, account);
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(TimelockController, AccessControlEnumerable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}
