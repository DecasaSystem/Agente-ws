// Informe 2026-12-11: gpt-4o escribe markdown y ningún canal lo entiende. En Instagram el
// cliente veía "**Cama Bali**" con los asteriscos; WhatsApp usa *negrita* de un solo signo.
const { formatoParaCanal } = require('../../verificacion');

const MD = '### Opciones\n**Cama Bali** en flor morado 🤩\n* 1.40: $2.480.000\n- 1.60: $2.980.000\nMira el [catálogo](https://x.co/c/camas) ![foto](https://res.cloudinary.com/a.jpg)';

describe('formatoParaCanal', () => {
  test('WhatsApp: negrita de un solo asterisco, títulos en negrita, viñetas', () => {
    const t = formatoParaCanal(MD, 'whatsapp');
    expect(t).toContain('*Opciones*');
    expect(t).toContain('*Cama Bali* en flor morado');
    expect(t).not.toMatch(/\*\*/);
    expect(t).not.toMatch(/#/);
    expect(t).toContain('• 1.40: $2.480.000');
  });

  test('Instagram: sin asteriscos, sin numerales, viñetas limpias', () => {
    const t = formatoParaCanal(MD, 'instagram');
    expect(t).not.toMatch(/\*/);
    expect(t).not.toMatch(/#/);
    expect(t).toContain('Cama Bali en flor morado');
    expect(t).toContain('• 1.40: $2.480.000');
    expect(t).toContain('• 1.60: $2.980.000');
  });

  test('los dos: enlace suelto (clicable) y sin la imagen en markdown', () => {
    for (const canal of ['whatsapp', 'instagram']) {
      const t = formatoParaCanal(MD, canal);
      expect(t).toContain('catálogo: https://x.co/c/camas');
      expect(t).not.toMatch(/\]\(|!\[/);
      expect(t).not.toContain('cloudinary');
    }
    expect(formatoParaCanal('[https://x.co/c](https://x.co/c)', 'whatsapp')).toBe('https://x.co/c');
  });

  test('no toca lo que no es formato: una cuenta, un precio, un texto normal', () => {
    expect(formatoParaCanal('2 * 3 = 6', 'instagram')).toBe('2 * 3 = 6');
    const normal = '¡Hola! 😊 La Cama Bali cuesta $2.880.000. ¿Qué medida te sirve?';
    expect(formatoParaCanal(normal, 'instagram')).toBe(normal);
    expect(formatoParaCanal(normal, 'whatsapp')).toBe(normal);
  });
});
