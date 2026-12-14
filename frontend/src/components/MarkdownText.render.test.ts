import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownText from './MarkdownText';
import RenderStepText from './RenderStepText';

const md = (text: string) => renderToStaticMarkup(createElement(MarkdownText, { text }));

describe('MarkdownText', () => {
  it('renders the subset as elements and keeps line breaks', () => {
    expect(md('**Non** mescolare\ntroppo\n\n- uno\n- due'))
      .toBe('<div class="sc-md"><p><strong>Non</strong> mescolare<br/>troppo</p><ul><li>uno</li><li>due</li></ul></div>');
  });

  it('never lets HTML in the text through', () => {
    const html = md('<img src=x onerror=alert(1)> **ok**');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('opens links in a new window', () => {
    expect(md('[fonte](https://example.com)')).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">fonte</a>');
  });
});

describe('RenderStepText with Markdown', () => {
  it('expands references inside formatted text, and an alias never becomes markup', () => {
    const html = renderToStaticMarkup(createElement(RenderStepText, {
      text: '**Aggiungi** {{ing:0|as=_burro_}} e mescola',
      ingredients: [{ sortOrder: 0, name: 'Burro', quantity: '50 g' }],
      tools: [],
      techniques: [],
    }));
    expect(html).toContain('<strong>Aggiungi</strong>');
    expect(html).toContain('50 g _burro_');
    expect(html).not.toContain('<em>');
  });

  it('colours durations and temperatures, but not the amount inside a reference', () => {
    const html = renderToStaticMarkup(createElement(RenderStepText, {
      text: 'Cuoci {{ing:0|q=2 h}} a **250 °C** per 7-8 minuti',
      ingredients: [{ sortOrder: 0, name: 'Pizza', quantity: '1' }],
      tools: [],
      techniques: [],
    }));
    expect(html).toContain('<strong><span class="font-semibold whitespace-nowrap text-temp">250 °C</span></strong>');
    expect(html).toContain('<span class="font-semibold whitespace-nowrap text-time">7-8 minuti</span>');
    expect(html.match(/text-time/g)).toHaveLength(1);
  });
});
