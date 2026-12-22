import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'

export default defineConfig({
  site: 'https://allymurray.github.io',
  base: '/insvkit',
  integrations: [
    starlight({
      title: 'InsvKit',
      description: 'Inspect, trim and verify Insta360 X5 recordings with TypeScript.',
      customCss: ['./src/styles/custom.css'],
      components: { Hero: './src/components/Hero.astro' },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/AllyMurray/insvkit' },
        { icon: 'seti:npm', label: 'npm', href: 'https://www.npmjs.com/package/insvkit' },
      ],
      editLink: { baseUrl: 'https://github.com/AllyMurray/insvkit/edit/main/docs-site/' },
      sidebar: [
        {
          label: 'Getting Started',
          items: ['getting-started/introduction', 'getting-started/installation', 'getting-started/quick-start'],
        },
        {
          label: 'Guides',
          items: [
            'guides/pairing', 'guides/keyframes', 'guides/segments', 'guides/telemetry',
            'guides/verification', 'guides/progress', 'guides/troubleshooting',
          ],
        },
        {
          label: 'API Reference',
          items: [
            'api/overview', 'api/inspection', 'api/trimming', 'api/recordings',
            'api/metadata', 'api/verification', 'api/errors',
          ],
        },
        {
          label: 'Examples',
          items: ['examples/batch', 'examples/retrim', 'examples/motion', 'examples/backup'],
        },
      ],
    }),
  ],
})
