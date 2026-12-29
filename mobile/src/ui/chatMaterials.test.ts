import { test } from 'bun:test'
import { phoneScreen } from './test/phoneScreen'

test('photo selection compresses in order, releases native images and only removes the generated JPEG', () => {
  phoneScreen(`
    mock.module('react-native', () => ({ Platform: { OS: 'android' } }))
    const removed = [], released = [], resized = []
    let permission = false, fail = '', canceled = false
    const asset = { uri: 'file:///original.png', fileName: '原图.png', width: 2400, height: 1600 }
    const result = () => ({ canceled, assets: [asset] })
    mock.module('expo-image-picker', () => ({
      requestCameraPermissionsAsync: async () => ({ granted: permission }),
      launchCameraAsync: result,
      launchImageLibraryAsync: result,
    }))
    mock.module('expo-document-picker', () => ({}))
    mock.module('expo-file-system', () => ({
      Paths: { cache: { uri: 'file:///cache/' } },
      File: class {
        constructor(uri) { this.uri = uri }
        delete() { removed.push(this.uri) }
      },
    }))
    const output = 'file:///cache/ImageManipulator/test.jpg'
    mock.module('expo-image-manipulator', () => ({
      SaveFormat: { JPEG: 'jpeg' },
      ImageManipulator: {
        manipulate(uri) {
          assert.equal(uri, asset.uri)
          return {
            resize(size) { resized.push(size) },
            async renderAsync() {
              if (fail === 'render') throw Error('render')
              return {
                async saveAsync(options) {
                  assert.deepEqual(options, { format: 'jpeg', compress: 0.72, base64: true })
                  if (fail === 'save') throw Error('save')
                  return { uri: fail === 'original' ? asset.uri : output, base64: fail === 'read' ? '' : 'YQ==' }
                },
                release() { released.push('rendered') },
              }
            },
            release() { released.push('context') },
          }
        },
      },
    }))
    const { pickChatMaterial } = require('./src/ui/chatMaterials')
    const { attachmentImageUri } = require('./src/ui/chat/attachmentPreview')
    await assert.rejects(pickChatMaterial('camera'), { name: 'NotAllowedError' })
    permission = true
    const [item] = await pickChatMaterial('camera')
    assert.equal(item.name, '原图.jpg')
    assert.equal(attachmentImageUri(item), 'data:image/jpeg;base64,YQ==')
    assert.deepEqual(resized, [{ width: 1280 }])
    assert.deepEqual(removed, [output])
    assert.deepEqual(released.splice(0), ['rendered', 'context'])
    for (fail of ['render', 'save', 'read']) {
      await assert.rejects(pickChatMaterial('photos'))
      assert.deepEqual(released.splice(0), fail === 'render' ? ['context'] : ['rendered', 'context'])
    }
    fail = 'original'
    await pickChatMaterial('photos')
    assert.deepEqual(removed, [output, output])
    const controller = new AbortController()
    controller.abort()
    assert.deepEqual(await pickChatMaterial('camera', controller.signal), [])
    canceled = true
    assert.deepEqual(await pickChatMaterial('photos'), [])
    assert.equal(resized.length, 5)
  `)
})
