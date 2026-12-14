// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

interface IFactoryAccept { function acceptPlatformWallet() external payable; }

/**
 * @dev A contract that refuses ETH. Used to prove that a fee recipient which
 *      cannot receive locks funds RATHER THAN destroying them, and that the
 *      situation is recoverable by re-pointing the wallet.
 *
 *      It can still call `acceptPlatformWallet`, which is the point: the
 *      two-step handshake proves the address can transact, not that it can
 *      receive ETH. Those are different properties and only one of them is
 *      checked on chain.
 */
contract EthRejector {
    function acceptWallet(address factory) external {
        IFactoryAccept(factory).acceptPlatformWallet();
    }

    /// @dev CO5 C3 — the accept path now carries a 1 wei probe. This contract
    ///      refuses it, which is the whole point: it must not become the wallet.
    function acceptWalletWithProbe(address factory) external payable {
        IFactoryAccept(factory).acceptPlatformWallet{ value: msg.value }();
    }
    receive() external payable { revert("no thanks"); }
}

/**
 * @dev A wallet that passes the CO5 C3 probe and turns hostile afterwards.
 *
 *      This is the residual risk that C3's own NatSpec admits: the probe proves
 *      the address accepts ETH FROM THE FACTORY at rotation time. Real payouts
 *      come from VAULTS, later. A Safe that gets paused, a contract that is
 *      upgraded, or one written as `require(msg.sender == factory)` all pass the
 *      probe and can still brick every sweep.
 *
 *      It exists so that residual risk is a TESTED property — funds locked,
 *      never lost, recoverable by rotating the wallet — rather than a sentence
 *      in a comment.
 */
contract TurncoatWallet {
    bool public hostile;

    function acceptWalletWithProbe(address factory) external payable {
        IFactoryAccept(factory).acceptPlatformWallet{ value: msg.value }();
    }

    function turn(bool v) external { hostile = v; }

    receive() external payable {
        require(!hostile, "turned hostile");
    }
}
