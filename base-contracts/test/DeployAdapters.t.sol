// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {Test} from "forge-std/Test.sol";
import {DeployAdapters} from "../script/DeployAdapters.s.sol";

contract DeployAdaptersHarness is DeployAdapters {
    function validateDeployment(address router_, address usdc) external view {
        _validateDeployment(router_, usdc);
    }
}

/// @notice Pre-broadcast guards for the Base-mainnet adapter deploy script.
contract DeployAdaptersTest is Test {
    address constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant ROUTER_WITH_CODE = address(0xBEEF);

    DeployAdapters internal script;
    DeployAdaptersHarness internal harness;

    function setUp() public {
        script = new DeployAdapters();
        harness = new DeployAdaptersHarness();
        vm.chainId(8453);
    }

    // The single test that touches the process-global ROUTER env var (Forge runs tests in
    // parallel); every other guard is exercised through the explicit-argument harness.
    function test_revertsWhenRouterEnvIsEmpty() public {
        vm.setEnv("ROUTER", "");
        vm.expectRevert("vm.envAddress: failed parsing $ROUTER as type `address`");
        script.run();
    }

    function test_revertsWhenRouterIsZero() public {
        vm.etch(BASE_MAINNET_USDC, hex"01");
        vm.expectRevert("DeployAdapters: ROUTER is required");
        harness.validateDeployment(address(0), BASE_MAINNET_USDC);
    }

    function test_revertsOutsideBaseMainnetBeforeBroadcast() public {
        vm.chainId(84532);
        vm.expectRevert("DeployAdapters: Base mainnet only");
        harness.validateDeployment(ROUTER_WITH_CODE, BASE_MAINNET_USDC);
    }

    function test_revertsWhenRouterHasNoCode() public {
        vm.etch(BASE_MAINNET_USDC, hex"01");
        vm.expectRevert("DeployAdapters: ROUTER has no code");
        harness.validateDeployment(ROUTER_WITH_CODE, BASE_MAINNET_USDC);
    }

    function test_revertsWhenUsdcHasNoCode() public {
        vm.etch(ROUTER_WITH_CODE, hex"01");
        vm.expectRevert("DeployAdapters: USDC has no code");
        harness.validateDeployment(ROUTER_WITH_CODE, BASE_MAINNET_USDC);
    }
}
