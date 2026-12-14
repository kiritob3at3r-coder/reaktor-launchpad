// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

/**
 * @title  Create2Deployer
 * @notice Deploys the hook to a mined address.
 *
 * @dev    Uniswap v4 encodes a hook's permissions in the low 14 bits of its own
 *         ADDRESS, so the hook cannot be deployed with a plain CREATE — its
 *         address has to be searched for. This helper performs the CREATE2 so
 *         the address depends only on (this contract, salt, initcode) and is
 *         therefore predictable off-chain.
 *
 *         It holds nothing and controls nothing; it exists purely so the mined
 *         address is reproducible.
 */
contract Create2Deployer {
    event Deployed(address indexed addr, bytes32 indexed salt);

    error DeployFailed();

    function deploy(bytes32 salt, bytes memory initCode) external returns (address addr) {
        assembly {
            addr := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        if (addr == address(0)) revert DeployFailed();
        emit Deployed(addr, salt);
    }

    /// @notice Address a given salt/initcode will produce. Used by the miner.
    function computeAddress(bytes32 salt, bytes32 initCodeHash) external view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash))))
        );
    }
}
