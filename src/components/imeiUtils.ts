import { extractCodeToken } from './scannerUtils';

export function isValidImei15(value: string): boolean {
  if (!/^\d{15}$/.test(value) || /^0{15}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    let digit = Number(value[i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(value[14]);
}

export function extractImeiToken(raw: string): string {
  const cleaned = extractCodeToken(raw);
  const matches = cleaned.match(/\d{15}/g) || [];
  const valid = matches.find((match) => isValidImei15(match));
  if (valid) return valid;
  if (matches[0]) return matches[0];
  return cleaned;
}
