const fs = require('node:fs');
const path = require('node:path');
const handler = fs.readFileSync(path.join(__dirname, '../../netlify/functions/gemini.js'), 'utf8')
    .replace(/^import [\s\S]*?from '[^']+';\n/, '')
    .split('export default async function gemini')[0] + '\nconst handler = event => handleEvent(event, process.env, \'deploy-preview\');';
const env = provider => ({
    LCORALS_AI_CONFIG: JSON.stringify({ provider, scope:'preview', budgetMicros:90000, minuteRequests:10, minorAccess:'synthetic' }),
    LCORALS_AI_SESSION_SECRET:'x'.repeat(43)
});
const policy = {
    admissionStore:()=>({}), admit:async()=>null, authorizePractice:async()=>true, permissionActive:async()=>true,
    configuration:environment=>JSON.parse(environment.LCORALS_AI_CONFIG || '{}'),
    issueSession:(_config,body)=>body.age === 'adult' || body.guardian === true ? {token:'synthetic'} : null,
    MAX_INPUT_BYTES:48000, MAX_OUTPUT_TOKENS:3000,
    publicPolicy:config=>config, sessionFromHeader:(_config,value)=>value === 'synthetic' ? {} : null
};
module.exports = {handler,env,policy};
