let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => text += d); process.stdin.on('end', () => {
    const key = process.env.ANTHROPIC_API_KEY || '';
    process.stdout.write(JSON.stringify({ blocked: ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK'].filter(n => process.env[n] !== undefined), keyLength: key.length, apiKey: key.startsWith('sk-ant-'), text, args: process.argv.slice(2), custom: process.env.CLAUDE_TEST_CUSTOM }));
    process.stderr.write('credential ' + key.slice(0, 8)); setTimeout(() => process.stderr.write(key.slice(8) + ' twice ' + key + '\n'), 10);
    process.exitCode = Number(process.env.CLAUDE_TEST_EXIT || 0);
  });