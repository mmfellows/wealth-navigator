import React from 'react';

// A text input for dollar amounts that shows thousands separators as you
// type. The value passed around is the formatted string; parseMoney turns
// it into a number.

export function formatMoneyInput(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  if (!cleaned) return '';
  const [whole, ...rest] = cleaned.split('.');
  const grouped = (whole.replace(/^0+(?=\d)/, '') || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return rest.length ? `${grouped}.${rest.join('').slice(0, 4)}` : grouped;
}

/** The number in a money field, or null when it is empty or not a number. */
export function parseMoney(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export const MoneyInput: React.FC<Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: string;
  onChange: (value: string) => void;
}> = ({ value, onChange, ...props }) => (
  <input
    {...props}
    type="text"
    inputMode="decimal"
    value={formatMoneyInput(value)}
    onChange={e => onChange(formatMoneyInput(e.target.value))}
  />
);
