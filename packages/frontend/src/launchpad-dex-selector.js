// User-selectable graduation venues for the NanoSwap Launchpad.
export const DEX_OPTIONS = Object.freeze([
  { bit: 1, id: "nanoswap", label: "NanoSwap" },
  { bit: 2, id: "pancakeswap", label: "PancakeSwap" },
  { bit: 4, id: "biswap", label: "Biswap" }
]);

export function selectedDexMask(root) {
  return DEX_OPTIONS.reduce((mask, option) => {
    const input = root.querySelector(`input[name="graduation-dex"][value="${option.id}"]`);
    return input?.checked ? mask | option.bit : mask;
  }, 0);
}

export function mountLaunchpadDexSelector(root, onSelectionChange = () => {}) {
  if (!root) throw new TypeError("Launchpad selector root is required");
  root.replaceChildren();
  const fieldset = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = "Choose graduation DEX venues";
  fieldset.append(legend);
  for (const option of DEX_OPTIONS) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = "graduation-dex";
    input.value = option.id;
    input.checked = true;
    input.addEventListener("change", () => {
      const mask = selectedDexMask(root);
      if (mask === 0) input.checked = true;
      onSelectionChange(selectedDexMask(root));
    });
    label.append(input, document.createTextNode(` ${option.label}`));
    fieldset.append(label);
  }
  root.append(fieldset);
  onSelectionChange(selectedDexMask(root));
  return { getSelectedDexMask: () => selectedDexMask(root) };
}
