const mongoose = require('mongoose')

function connectDb(uri) {
  return mongoose.connect(uri, {
    serverSelectionTimeoutMS: 8000,
    maxPoolSize: 20,
    autoIndex: false,
    bufferCommands: false,
  })
}

module.exports = { connectDb }
