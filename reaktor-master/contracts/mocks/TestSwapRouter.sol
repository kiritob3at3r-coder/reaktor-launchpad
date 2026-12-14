// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { PoolSwapTest } from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import { IPoolManager } from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import { PoolModifyLiquidityTest } from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";

/**
 * @dev Thin wrapper so Hardhat compiles Uniswap's own PoolSwapTest router.
 *
 *      TEST ONLY. It exists to drive real swaps through the real PoolManager in
 *      test/v4-integration.test.ts, which is how the hook's afterSwap delta
 *      accounting gets exercised for real rather than asserted about.
 *
 *      Never deploy this to a live network — 01-deploy-core.ts does not
 *      reference it, and it lives under mocks/ for that reason.
 */
contract TestSwapRouter is PoolSwapTest {
    constructor(IPoolManager _manager) PoolSwapTest(_manager) { }
}

/**
 * @dev TEST ONLY. Lets a third party add liquidity to our permissionless pool,
 *      so we can prove (Change Order 01, Ruling E) that outside liquidity does
 *      NOT reduce the vault's fee capture — the hook charges the whole swap
 *      regardless of whose liquidity fills it.
 */
contract TestLiquidityRouter is PoolModifyLiquidityTest {
    constructor(IPoolManager _manager) PoolModifyLiquidityTest(_manager) { }
}
