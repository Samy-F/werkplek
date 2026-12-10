// Copies xterm.js out of the editor (as the extension does at runtime) for the browser tests. Run with the editor as node.
const { prepareVendor } = require('../../out/src/core/vendor');
prepareVendor(process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app', require('path').join(__dirname, '.vendor'), 'test');
console.log('vendor ok');
