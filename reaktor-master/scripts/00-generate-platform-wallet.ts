import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * Generates the platform fee-recipient wallet for the TEST phase (brief §3).
 *
 * This wallet receives creation fees, platform trading-fee sweeps, and
 * migration fees. It is deliberately a throwaway EOA: the factory exposes a
 * two-step recipient rotation, so moving to a hardware-backed address later
 * touches ONE storage slot and needs no redeploys anywhere.
 */
function main() {
  const wallet = ethers.Wallet.createRandom();
  const envPath = path.join(__dirname, "..", ".env");

  let env = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";

  const upsert = (key: string, value: string) => {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    env = re.test(env) ? env.replace(re, line) : env.trimEnd() + `\n${line}\n`;
  };

  upsert("PLATFORM_WALLET_ADDRESS", wallet.address);
  upsert("PLATFORM_WALLET_KEY", wallet.privateKey);

  fs.writeFileSync(envPath, env, { mode: 0o600 });

  console.log("");
  console.log("  Platform wallet generated");
  console.log("  ------------------------------------------------------------");
  console.log(`  address : ${wallet.address}`);
  console.log(`  written : ${envPath}  (mode 0600)`);
  console.log("");
  console.log("  ############################################################");
  console.log("  #  WARNING                                                 #");
  console.log("  #  The PRIVATE KEY is now in .env in PLAINTEXT.            #");
  console.log("  #                                                          #");
  console.log("  #  - .env is gitignored. Never commit it. Never paste it.  #");
  console.log("  #  - This is a TEST-PHASE wallet only.                     #");
  console.log("  #  - Before mainnet, rotate to a hardware-backed address   #");
  console.log("  #    via proposePlatformWallet() / acceptPlatformWallet(). #");
  console.log("  #  - Anyone with this key takes ALL platform revenue.      #");
  console.log("  ############################################################");
  console.log("");
}

main();
