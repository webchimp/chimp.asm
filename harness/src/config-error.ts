// Error de configuración (config.json inválido o ilegible). Vive aparte para que config.ts y config-sections.ts lo
// compartan sin un ciclo de imports; config.ts lo vuelve a exportar con el mismo nombre.
export class ConfigError extends Error {}
