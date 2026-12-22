const path = require("node:path");
const { selectFlavor } = require("../flavors.cjs");

// electron-builder's protocols option does not register schemes for the NSIS target.
// Explicit NSIS hooks own the installed executable's registration and removal.
module.exports = {
  extends: path.join(__dirname, "../electron-builder.yml"),
  nsis: { include: path.join(__dirname, `windows-protocol-${selectFlavor().id}.nsh`) },
};
