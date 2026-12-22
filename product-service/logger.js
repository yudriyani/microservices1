function log(level, msg, fields = {}) {
    const line = { time: new Date().toISOString(), level, msg, service: 'product-service', ...fields };
    process.stdout.write(JSON.stringify(line) + '\n');
}

module.exports = { log };