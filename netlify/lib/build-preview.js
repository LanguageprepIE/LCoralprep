import { writeFileSync } from 'node:fs';
const policy = JSON.parse(process.env.LCORALS_PREVIEW_CONFIG || 'null');
if (process.env.CONTEXT !== 'deploy-preview' || policy?.scope !== 'preview')
    throw Error('Deploy Preview policy must stay in the preview build context');
writeFileSync(new URL('./preview-policy.js', import.meta.url), 'export default ' + JSON.stringify(policy) + ';\n');
