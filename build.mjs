// Builds the single-file app: inlines src/dsp.js into src/app.html and writes index.html.
import { readFileSync, writeFileSync } from 'node:fs';
const app = readFileSync(new URL('./src/app.html', import.meta.url), 'utf8');
const dsp = readFileSync(new URL('./src/dsp.js', import.meta.url), 'utf8');
if (!app.includes('/*DSP*/')) throw new Error('src/app.html is missing the /*DSP*/ placeholder');
if (dsp.includes('</script')) throw new Error('src/dsp.js must not contain a closing script tag');
writeFileSync(new URL('./index.html', import.meta.url), app.replace('/*DSP*/', () => dsp));
console.log('Wrote index.html');
