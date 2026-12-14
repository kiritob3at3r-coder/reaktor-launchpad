// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

interface IFactoryAccept { function acceptPlatformWallet() external payable; }
interface IVaultPeek { function holderPool() external view returns (uint256); }
interface IFactoryPeek {
    function tokenCount() external view returns (uint256);
    function allTokens(uint256) external view returns (address);
    function vaultForToken(address) external view returns (address);
}

/**
 * @dev Test doubles for CO5 C1's pairing proofs.
 *
 *      The real locker's `migrator` is `immutable`, which is exactly what makes
 *      the pairing checkable — and exactly what makes it impossible to build the
 *      MISMATCHED case with the real contract. So the mock keeps the same
 *      surface with a setter, which lets a test construct the broken pairing
 *      the factory must now refuse.
 */
contract MockLocker {
    address public migrator;
    function setMigrator(address m) external { migrator = m; }
}

contract MockPairedMigrator {
    address public immutable locker;
    address public immutable hook;
    constructor(address locker_, address hook_) { locker = locker_; hook = hook_; }
    function migrate(address, uint256) external payable { }
    receive() external payable { }
}

/**
 * @dev Records what the world looked like at the instant the creation fee
 *      arrived. Used to prove CO5 C4's reordering observably rather than by
 *      reading the diff: under the new ordering the creator's initial buy has
 *      already routed its fee, so the vault's holder pool is non-zero when the
 *      platform is paid. Under the old ordering it was zero.
 */
contract CreationFeeSpy {
    bool public wasPaid;
    uint256 public holderPoolAtPayment;
    address public factory;

    function acceptWalletWithProbe(address factory_) external payable {
        factory = factory_;
        IFactoryAccept(factory_).acceptPlatformWallet{ value: msg.value }();
    }

    receive() external payable {
        // The probe from acceptPlatformWallet arrives before `factory` is even
        // useful; only record once a token exists.
        if (factory == address(0)) return;
        uint256 n = IFactoryPeek(factory).tokenCount();
        if (n == 0) return;
        address token = IFactoryPeek(factory).allTokens(n - 1);
        address vault = IFactoryPeek(factory).vaultForToken(token);
        holderPoolAtPayment = IVaultPeek(vault).holderPool();
        wasPaid = true;
    }
}
