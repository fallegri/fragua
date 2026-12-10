import { existsSync } from "node:fs";
import { configPath, defaultConfig, homeDir, saveConfig } from "@codeai/core";

const file = configPath();
if (existsSync(file)) {
  console.log(`Ya existe: ${file}`);
} else {
  saveConfig(defaultConfig());
  console.log(`Config creada: ${file}`);
}
console.log(`Home: ${homeDir()}`);
console.log("Edita el archivo para añadir tus API keys o el workspace.");
