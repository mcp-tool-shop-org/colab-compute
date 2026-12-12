// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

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
        alt: 'colab-compute',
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
      customCss: ['./src/styles/starlight-custom.css'],
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
