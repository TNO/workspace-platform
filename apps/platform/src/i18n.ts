let messages: Record<string, string> = {};

export function configureI18n(locale = 'en', catalog: Record<string, string> = {}): void {
  document.documentElement.lang = new Intl.Locale(locale).toString();
  messages = catalog;
}

export function t(message: string, values: Record<string, string | number> = {}): string {
  const translated = Object.hasOwn(messages, message) ? messages[message] : message;
  return translated.replace(/\{(\w+)\}/g, (placeholder, key: string) => values[key] === undefined ? placeholder : String(values[key]));
}
