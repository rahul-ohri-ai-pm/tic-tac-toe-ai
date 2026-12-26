/** @jest-environment node */
import { spawn } from 'child_process'
import { once } from 'events'
import { io } from 'socket.io-client'

const PORT = 3999
let server
let clients

const connect = async () => {
  const socket = io(`http://localhost:${PORT}`, { transports: ['websocket'], forceNew: true })
  clients.push(socket)
  await once(socket, 'connect')
  return socket
}

const startGame = async () => {
  const [host, guest] = [await connect(), await connect()]
  host.emit('game:create')
  const [{ roomId }] = await once(host, 'game:created')
  const started = once(host, 'gameStarted')
  guest.emit('game:join', roomId)
  await started
  return { host, guest, roomId }
}

const play = async ({ host, guest, roomId }, moves) => {
  for (const [i, index] of moves.entries()) {
    const event = i === moves.length - 1 ? 'gameOver' : 'moveMade'
    const seen = Promise.all([once(host, event), once(guest, event)])
    ;(i % 2 ? guest : host).emit('makeMove', { roomId, index })
    await seen
  }
}

// Messages from one socket are handled in order, so a reply here means the earlier ones are done.
const settled = async (socket) => {
  const reply = once(socket, 'error')
  socket.emit('game:join', 'no-such-room')
  await reply
}

beforeAll(async () => {
  server = spawn('node', ['index.js'], { cwd: __dirname, env: { ...process.env, PORT, CORS_ORIGIN: '*' } })
  await new Promise((resolve) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('Server started') && resolve())
  })
})
afterAll(() => server.kill('SIGKILL'))
beforeEach(() => { clients = [] })
afterEach(() => clients.forEach((c) => c.disconnect()))

it('survives malformed messages', async () => {
  const socket = await connect()
  for (const bad of [undefined, null, 5, 'x', {}, { roomId: {} }]) {
    for (const event of ['makeMove', 'resetGame', 'leaveGame', 'game:join']) socket.emit(event, bad)
  }
  await startGame()
})

it.each([
  ['disconnects', (guest) => guest.disconnect()],
  ['leaves', (guest, roomId) => guest.emit('leaveGame', roomId)],
])('tells the opponent and closes the room when a player %s', async (_name, leave) => {
  const { host, guest, roomId } = await startGame()
  const left = once(host, 'playerLeft')
  leave(guest, roomId)
  await left

  const late = await connect()
  const refused = once(late, 'error')
  late.emit('game:join', roomId)
  expect((await refused)[0].message).toBe('Game not found')
})

it('keeps the game when Join is clicked twice', async () => {
  const { host, guest, roomId } = await startGame()
  const left = jest.fn()
  host.on('playerLeft', left)
  guest.emit('game:join', roomId)
  const moved = once(guest, 'moveMade')
  host.emit('makeMove', { roomId, index: 0 })
  await moved
  expect(left).not.toHaveBeenCalled()
})

it('ignores moves after a win and squares off the board', async () => {
  const game = await startGame()
  const moves = []
  game.guest.on('moveMade', (m) => moves.push(m))
  for (const index of [-1, 9, 'length', undefined, { toString: null }]) game.host.emit('makeMove', { roomId: game.roomId, index })
  await play(game, [0, 3, 1, 4, 2])
  game.host.emit('makeMove', { roomId: game.roomId, index: 8 })
  await settled(game.host)
  expect(moves).toHaveLength(4)
})

it('resets a finished game once, and only for its players', async () => {
  const game = await startGame()
  const { host, guest, roomId } = game
  await play(game, [0, 3, 1, 4, 2])
  const resets = []
  host.on('gameReset', (r) => resets.push(r))

  const stranger = await connect()
  stranger.emit('resetGame', roomId)
  await settled(stranger)
  expect(resets).toHaveLength(0)

  const reset = once(host, 'gameReset')
  host.emit('resetGame', roomId)
  await reset
  guest.emit('resetGame', roomId)
  await settled(guest)
  expect(resets).toHaveLength(1)
})
