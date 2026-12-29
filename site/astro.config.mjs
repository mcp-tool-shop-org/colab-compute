// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

/**
 * Recursively mark Expressive Code <pre> elements as keyboard-focusable scroll regions.
 * @param {any} node
 * @param {string} label
 */
function markPreFocusable(node, label) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'element' && node.tagName === 'pre') {
    node.properties = node.properties ?? {};
    if (node.properties.tabIndex === undefined && node.properties.tabindex === undefined) {
      node.properties.tabindex = '0';
    }
    if (!node.properties.role) {
      node.properties.role = 'region';
    }
    if (!node.properties['aria-label'] && !node.properties.ariaLabel) {
      node.properties['aria-label'] = label;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      markPreFocusable(child, label);
    }
  }
}

/** Expressive Code plugin ensuring every rendered code block is a focusable region. */
const focusableCodeBlocksPlugin = {
  name: 'focusable-code-blocks',
  hooks: {
    postprocessRenderedBlock(/** @type {any} */ context) {
      const codeBlock = context?.codeBlock;
      const metaTitle =
        typeof codeBlock?.meta === 'string'
          ? /title="([^"]+)"/.exec(codeBlock.meta)?.[1]
          : undefined;
      const language =
        typeof codeBlock?.language === 'string' && codeBlock.language.trim()
          ? codeBlock.language.trim()
          : '';
      const label = metaTitle
        ? `${metaTitle} code block`
        : language
          ? `${language} code block`
          : 'Code block';
      markPreFocusable(context?.renderData?.blockAst, label);
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/colab-compute',
  integrations: [
    starlight({
      title: 'colab-compute',
      description:
        'Zero-dependency Node.js/TypeScript engine and CLI for spending Google Colab Compute Units safely — T4-first capacity fallback, ToS-compliant Ollama-over-Colab, 2x T4 horizontal task sharding, CU budget caps, and orphan-VM cleanup.',
      logo: {
        src: './src/assets/logo.png',
        alt: '',
        href: '/colab-compute/',
        replacesTitle: false,
      },
      disable404Route: true,
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/colab-compute' },
      ],
      sidebar: [
        {
          label: 'Handbook',
          items: [{ autogenerate: { directory: 'handbook' } }],
        },
      ],
      components: {
        Search: './src/components/Search.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
      },
      expressiveCode: {
        plugins: [focusableCodeBlocksPlugin],
      },
      customCss: ['./src/styles/starlight-custom.css'],
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
