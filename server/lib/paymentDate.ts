// Payment calendar dates use ISO on the wire. Never guess the order of slash dates.
export function parsePaymentDate(value: unknown): Date {
  if (value === undefined || value === null || value === '') return new Date();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw Object.assign(new Error('Payment date must use YYYY-MM-DD.'), {statusCode: 400});
  }
  const date = new Date(value + 'T12:00:00.000Z');
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw Object.assign(new Error('Enter a valid payment date.'), {statusCode: 400});
  }
  return date;
}
