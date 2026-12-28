const COMMERCE_ABI = [
  "function widgetSwap(address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline) returns (uint256 amountOut)"
];

const DEXES = [
  { bit: 1, key: "nano", label: "NanoSwap" },
  { bit: 2, key: "pancakeswap", label: "PancakeSwap" },
  { bit: 4, key: "biswap", label: "Biswap" }
];

export function mountNanoSwapEmbed(root, { ethers, config, onStatus = () => {} }) {
  if (!root || !ethers || !config?.v2?.commerceB2BV2) throw new Error("NanoSwap embed requires root, ethers and V2 deployment config");
  root.innerHTML = `
    <section class="nanoswap-embed" aria-label="NanoSwap widget">
      <h3>NanoSwap</h3>
      <label>DEX venue<select name="venue"><option value="nano">NanoSwap</option><option value="pancakeswap">PancakeSwap</option><option value="biswap">Biswap</option></select></label>
      <label>Token in<input name="tokenIn" placeholder="0x…" required /></label>
      <label>Token out<input name="tokenOut" placeholder="0x…" required /></label>
      <label>Amount in<input name="amountIn" inputmode="decimal" placeholder="1.0" required /></label>
      <label>Minimum output<input name="minOut" inputmode="decimal" placeholder="0" value="0" /></label>
      <button type="button" data-action="swap">Connect wallet & swap</button>
      <output aria-live="polite"></output>
    </section>`;
  const form = root.querySelector(".nanoswap-embed");
  const output = form.querySelector("output");
  const status = (message, error = false) => { output.textContent = message; output.dataset.error = String(error); onStatus({ message, error }); };
  form.querySelector('[data-action="swap"]').addEventListener("click", async () => {
    try {
      if (!globalThis.ethereum) throw new Error("No injected EVM wallet was found.");
      const venue = form.querySelector('[name="venue"]').value;
      const router = config.routers?.[venue] || (venue === "nano" ? config.nanoRouter : null);
      if (!router) throw new Error(`No ${venue} router is configured for this chain.`);
      const tokenIn = ethers.getAddress(form.querySelector('[name="tokenIn"]').value.trim());
      const tokenOut = ethers.getAddress(form.querySelector('[name="tokenOut"]').value.trim());
      const amountText = form.querySelector('[name="amountIn"]').value.trim();
      const minText = form.querySelector('[name="minOut"]').value.trim() || "0";
      if (!amountText || Number(amountText) <= 0) throw new Error("Enter a positive amount.");
      status("Connecting wallet…");
      const provider = new ethers.BrowserProvider(globalThis.ethereum);
      await provider.send("eth_requestAccounts", []);
      const signer = await provider.getSigner();
      const network = await provider.getNetwork();
      if (config.chainId && BigInt(config.chainId) !== network.chainId) throw new Error("Wallet is connected to the wrong network.");
      const tokenAbi = ["function decimals() view returns(uint8)", "function approve(address,uint256) returns(bool)"];
      const inputToken = new ethers.Contract(tokenIn, tokenAbi, signer);
      const outputToken = new ethers.Contract(tokenOut, tokenAbi, signer);
      const decimals = await inputToken.decimals();
      const outputDecimals = await outputToken.decimals();
      const amountIn = ethers.parseUnits(amountText, decimals);
      const minOut = ethers.parseUnits(minText, outputDecimals);
      const commerce = new ethers.Contract(config.v2.commerceB2BV2, COMMERCE_ABI, signer);
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
      status("Approving input token…");
      await (await inputToken.approve(await commerce.getAddress(), amountIn)).wait();
      status("Submitting swap…");
      const tx = await commerce.widgetSwap(router, tokenIn, tokenOut, amountIn, minOut, deadline);
      status(`Transaction submitted: ${tx.hash}`);
      const receipt = await tx.wait();
      status(`Swap confirmed in block ${receipt.blockNumber}.`);
    } catch (error) {
      status(error?.shortMessage || error?.reason || error?.message || "Swap failed.", true);
    }
  });
  return { destroy() { root.replaceChildren(); } };
}

export function mountLaunchpadDexSelection(root, onMaskChange = () => {}) {
  if (!root) throw new Error("A launchpad selector root is required");
  root.innerHTML = `<fieldset class="nanoswap-dex-selection"><legend>Graduation venues</legend>${DEXES.map(d => `<label><input type="checkbox" value="${d.bit}" checked /> ${d.label}</label>`).join("")}</fieldset>`;
  const inputs = [...root.querySelectorAll('input[type="checkbox"]')];
  const getMask = () => inputs.reduce((mask, input) => input.checked ? mask | Number(input.value) : mask, 0);
  for (const input of inputs) input.addEventListener("change", () => {
    if (getMask() === 0) { input.checked = true; }
    onMaskChange(getMask());
  });
  onMaskChange(getMask());
  return { getSelectedDexMask: getMask, destroy() { root.replaceChildren(); } };
}
