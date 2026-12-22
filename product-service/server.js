require('dotenv').config();
const app = require('./app');
const { publisher } = require('./events');

const PORT = process.env.PORT || 3000;

publisher.connect();

app.listen(PORT, () => {
    console.log(`Product service berjalan di http://localhost:${PORT}`);
});