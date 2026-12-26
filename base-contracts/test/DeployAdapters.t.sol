// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {Test} from "forge-std/Test.sol";
import {DeployAdapters} from "../script/DeployAdapters.s.sol";

/// @notice Pre-broadcast guards for the Base-mainnet adapter deploy script.
contract DeployAdaptersTest is Test {
    address constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant ROUTER_WITH_CODE = address(0xBEEF);

    DeployAdapters internal script;

    function setUp() public {
        script = new DeployAdapters();
        vm.chainId(8453);
        vm.setEnv("USDC", vm.toString(BASE_MAINNET_USDC));
        vm.setEnv("ROUTER", vm.toString(ROUTER_WITH_CODE));
    }

    function test_revertsWhenRouterIsEmpty() public {
        vm.setEnv("ROUTER", "");
        vm.etch(BASE_MAINNET_USDC, hex"01");
        vm.expectRevert();
        script.run();
    }

    function test_revertsOutsideBaseMainnetBeforeBroadcast() public {
        vm.chainId(84532);
        vm.etch(BASE_MAINNET_USDC, hex"01");
        vm.etch(ROUTER_WITH_CODE, hex"01");
        vm.expectRevert("DeployAdapters: Base mainnet only");
        script.run();
    }

    function test_revertsWhenRouterHasNoCode() public {
        vm.etch(BASE_MAINNET_USDC, hex"01");
        vm.expectRevert("DeployAdapters: ROUTER has no code");
        script.run();
    }

    function test_revertsWhenUsdcHasNoCode() public {
        vm.etch(ROUTER_WITH_CODE, hex"01");
        vm.expectRevert("DeployAdapters: USDC has no code");
        script.run();
    }
}
