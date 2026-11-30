// Credential patterns shared by the host's profile validation and the site publish guard.
export const publishSecretShapes = [
  [/\b(?:sk[-_]|pk[-_]|ghp_|gho_|ghs_|ghu_|github_pat_|xai[-_]|glpat-|npm_|hf_|tskey-|xox[abposr]-)[A-Za-z0-9_-]{8,}|\bBearer [A-Za-z0-9_-]{24,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./, 'secret-shaped string'],
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/, 'private key header'],
  [/\bapi_key\s*=\s*["'][^"']+["']/i, 'API key assignment'],
];
