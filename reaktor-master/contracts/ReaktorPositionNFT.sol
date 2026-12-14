// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.26;

import { IReaktorVault } from "./interfaces/IReaktor.sol";

/**
 * @title  ReaktorPositionNFT
 * @notice Soulbound ERC-721 recording a holder's position in one token.
 *
 * @dev    IMMUTABLE by design (brief §0.5) — it is a position record, there is
 *         nothing to upgrade. Deployed per token by the factory.
 *
 *         Soulbound is load-bearing, not decorative: if positions were
 *         transferable, rank could be bought and sold independently of the
 *         tokens it represents, which breaks the entire "only active holders
 *         earn" mechanic (spec §2).
 */
contract ReaktorPositionNFT {
    string public name;
    string public symbol;
    address public vault;

    /// @dev NOT initialised inline: this contract is deployed as an EIP-1167
    ///      clone, and clones do not run constructors, so an inline initialiser
    ///      would leave it at 0 and make the first minted id collide with the
    ///      "no position" sentinel. Set in `initialize` instead.
    uint256 public nextTokenId;
    uint256 public totalMinted;
    uint256 public totalBurned;

    mapping(uint256 => address) public ownerOf;
    mapping(address => uint256) public tokenIdOf;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    error OnlyVault();
    error Soulbound();
    error AlreadyMinted();
    error NoPosition();
    error AlreadyInitialized();

    function initialize(string calldata name_, string calldata symbol_, address vault_) external {
        if (vault != address(0)) revert AlreadyInitialized();
        name = name_;
        symbol = symbol_;
        vault = vault_;
        nextTokenId = 1; // token id 0 is reserved as "no position"
    }

    modifier onlyVault() {
        if (msg.sender != vault) revert OnlyVault();
        _;
    }

    /// @notice Mint on a holder's first genuine buy.
    function mintTo(address holder) external onlyVault returns (uint256 tokenId) {
        if (tokenIdOf[holder] != 0) revert AlreadyMinted();
        tokenId = nextTokenId++;
        ownerOf[tokenId] = holder;
        tokenIdOf[holder] = tokenId;
        balanceOf[holder] = 1;
        totalMinted++;
        emit Transfer(address(0), holder, tokenId);
    }

    /// @notice Burn on full exit or death.
    function burnFrom(address holder) external onlyVault {
        uint256 tokenId = tokenIdOf[holder];
        if (tokenId == 0) return; // idempotent: nothing to burn
        delete ownerOf[tokenId];
        delete tokenIdOf[holder];
        delete balanceOf[holder];
        totalBurned++;
        emit Transfer(holder, address(0), tokenId);
    }

    // ------------------------------------------------------------ soulbound

    function transferFrom(address, address, uint256) external pure {
        revert Soulbound();
    }

    function safeTransferFrom(address, address, uint256) external pure {
        revert Soulbound();
    }

    function safeTransferFrom(address, address, uint256, bytes calldata) external pure {
        revert Soulbound();
    }

    function approve(address, uint256) external pure {
        revert Soulbound();
    }

    function setApprovalForAll(address, bool) external pure {
        revert Soulbound();
    }

    function getApproved(uint256) external pure returns (address) {
        return address(0);
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    // ------------------------------------------------------------ metadata

    /**
     * @notice Minimal on-chain metadata (brief §4: rank data is a nice-to-have,
     *         not required for v1). The frontend renders the reactor-core ring
     *         from the vault's live `decayRatioOf` / `pointsOf` views.
     */
    function tokenURI(uint256 tokenId) external view returns (string memory) {
        if (ownerOf[tokenId] == address(0)) revert NoPosition();
        return string.concat("reaktor://position/", _toString(tokenId));
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 // ERC165
            || interfaceId == 0x80ac58cd // ERC721
            || interfaceId == 0x5b5e139f; // ERC721Metadata
    }

    function _toString(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) len++;
        bytes memory b = new bytes(len);
        while (v != 0) {
            b[--len] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        return string(b);
    }
}
