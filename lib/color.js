// Simple ANSI color helper for clean console logging without extra dependencies
export const color = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bgBlue: '\x1b[44m',
  bgGreen: '\x1b[42m'
};

export const log = {
  info: (text) => console.log(`${color.cyan}ℹ [INFO]${color.reset} ${text}`),
  success: (text) => console.log(`${color.green}✔ [SUCCESS]${color.reset} ${text}`),
  warn: (text) => console.log(`${color.yellow}⚠ [WARN]${color.reset} ${text}`),
  error: (text) => console.log(`${color.red}✖ [ERROR]${color.reset} ${text}`),
  antiBan: (text) => console.log(`${color.magenta}🛡 [ANTI-BAN]${color.reset} ${text}`)
};
