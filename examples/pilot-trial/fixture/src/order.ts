export interface Line {
  unitPriceCents: number;
  quantity: number;
}

export function totalCents(lines: readonly Line[]): number {
  return lines.reduce((sum, line) => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 ||
        !Number.isSafeInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
      throw new RangeError('Invalid order line');
    }
    return sum + line.unitPriceCents * line.quantity;
  }, 0);
}
