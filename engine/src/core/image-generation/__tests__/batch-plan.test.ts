import { describe, expect, it } from 'vitest'
import { delegatedPlan, directPlan } from '../batch-plan.js'
import { imageParameterPresets } from '../../media-models.js'

describe('direct image model: count intended deliverables, not inputs or subjects', () => {
  it.each([
    ['在出两个 连贯动作的 老人吧可乐放下 然后 走过来 两个画面', 2, true],
    ['再出两个连贯动作的画面：老人把可乐放下，然后走过来。', 2, true],
    ['老人把可乐放下，然后走过来，两个画面。', 2, true],
    ['生成两张小猫图', 2, false],
    ['出两个 中国人能飞 的图', 2, false],
    ['出两个图', 2, false],
    ['出两个不同版本的图片', 2, false],
    ['生成 2 个独立图片', 2, false],
    ['画两个中国人在天上飞', 1, false],
    ['画两个中国人在天上飞的图', 1, false],
    ['一张图片里有两个人', 1, false],
    ['把两张参考图合成一张', 1, false],
    ['参考这三张图片生成一张新图', 1, false],
    ['生成两张，每张里面有三个人', 2, false],
    ['画两个图标在一张纸上', 1, false],
    ['给我三张不同的图', 3, false],
    ['老人放下可乐，三个独立画面。', 3, false],
    ['Generate three consecutive images: a bottle drops, then a man walks, then he stops.', 3, true],
    ['Draw two people seated in a fishing boat.', 1, false],
    ['再画两个老人一起走过来', 1, false],
    ['小猫坐在两张桌子旁边', 1, false],
    ['参考两张图，生成一张三格漫画，包含三帧画面', 1, false],
    ['参考两张图，将杯子摆在小猫旁边。', 1, false],
    ['Use three reference images to draw a cat', 1, false],
    ['画一张图，有三张照片挂在墙上', 1, false]
  ] as const)('%s', (prompt, count, sequence) => {
    const frames = directPlan(prompt)
    expect(frames).toHaveLength(count)
    expect(frames.map((f) => !!f.useLastImage)).toEqual(Array.from({ length: count }, (_, i) => i > 0 && sequence))
    if (count === 1) expect(frames[0].prompt).toBe(prompt)
  })
  it.each([
    ['参考刚才那张原图，再画两个连续画面', true],
    ['参考上一张原图，再出两个连贯动作的画面', true],
    ['不要参考上一张图，画一张新的', false],
    ['老人放下可乐，然后走过来，两个画面', false],
    ['Use the previous image to generate two consecutive images', true],
    ['给我三个老人，别用上一张图片', false]
  ] as const)('%s: only explicit prior-image references', (prompt, expected) =>
    expect(!!directPlan(prompt)[0].useLastImage).toBe(expected)
  )
  it('honors explicit direct controls, compound counts, and storyboard lists without a 3-image cap', () => {
    expect(directPlan('小猫钓鱼', { count: 5, mode: 'independent' }).map((f) => f.useLastImage)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    ])
    expect(directPlan('画四张小猫图')).toHaveLength(4)
    expect(directPlan('生成十二张不同视角的小猫')).toHaveLength(12)
    expect(directPlan('输出二十五帧连贯分镜')).toHaveLength(25)
    expect(directPlan('出两百零五帧完整剧情分镜')).toHaveLength(205)
    expect(directPlan('Generate twenty-five consecutive frames of the scene')).toHaveLength(25)
    expect(directPlan('画一只小猫坐在窗边')).toHaveLength(1)
    expect(directPlan('用三张参考图把主角画成水彩风')).toHaveLength(1)
    expect(delegatedPlan({ frames: Array.from({ length: 4 }, (_, i) => ({ prompt: `猫 ${i + 1}` })) }).frames).toHaveLength(4)
    expect(delegatedPlan({ frames: Array.from({ length: 205 }, (_, i) => ({ prompt: `分镜 ${i + 1}` })) }).frames).toHaveLength(205)
    expect(() => delegatedPlan({ frames: [] })).toThrow('至少提供一个')
    expect(() => directPlan('小猫钓鱼', { count: 0 })).toThrow('大于等于 1')
  })

  it('expands explicit storyboard lists for "all frames" and clarifies when direct mode has no list', () => {
    const script = [
      '按剧情把全部分镜都出出来：',
      '第1帧：主角推开木门走进雨夜。',
      '第2帧：主角撑开黑伞回头张望。',
      '第3帧：巷口路灯下出现陌生人的背影。',
      '第4帧：主角快步追上前去。',
      '第5帧：两人在雨中停下对视。'
    ].join('\n')
    const frames = directPlan(script)
    expect(frames).toHaveLength(5)
    expect(frames.map((f) => !!f.useLastImage)).toEqual([false, true, true, true, true])
    expect(frames[0].prompt).toContain('第1帧：主角推开木门走进雨夜。')
    expect(frames[4].prompt).toContain('第5帧：两人在雨中停下对视。')

    const numbered = [
      '请把下面全部分镜按顺序画出来：',
      '1. 雨滴落在玻璃窗上',
      '2. 桌上台灯点亮',
      '3. 人物翻开笔记本',
      '4. 窗外闪电划过'
    ].join('\n')
    expect(directPlan(numbered)).toHaveLength(4)

    expect(() => directPlan('按照剧情把所有分镜都出出来')).toThrow('无法从无清单文本自动推断分镜总数')
  })

  it('validates referencePaths on single and batched delegated plans and rejects remote or mixed inputs', () => {
    expect(delegatedPlan({ prompt: '画角色转身', referencePaths: ['  .ae/attachments/sheet.png  '] })).toEqual({
      frames: [{ prompt: '画角色转身', referencePaths: ['.ae/attachments/sheet.png'] }],
      only: false,
    })
    expect(delegatedPlan({
      frames: [
        { prompt: '第一帧', referencePaths: ['refs/hero.png'] },
        { prompt: '第二帧', useLastImage: true, referencePaths: ['refs/hero.png', 'refs/prop.webp'] },
      ],
      onlyRequestedDeliverable: true,
    })).toEqual({
      frames: [
        { prompt: '第一帧', referencePaths: ['refs/hero.png'] },
        { prompt: '第二帧', useLastImage: true, referencePaths: ['refs/hero.png', 'refs/prop.webp'] },
      ],
      only: true,
    })
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['https://example.com/cat.png'] })).toThrow('不支持远程 URL')
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['data:image/png;base64,AA=='] })).toThrow('不支持远程 URL')
    expect(() => delegatedPlan({ prompt: '猫', referencePaths: ['1.png', '2.png', '3.png', '4.png', '5.png'] })).toThrow('最多指定 4')
    expect(() => delegatedPlan({ frames: [{ prompt: '猫' }], referencePaths: ['1.png'] })).toThrow('不要与单图参数混用')
  })

  it('enforces fixed size enums for official OpenAI models and supports native aspectRatio and 1K–4K sizes for modern/proxy models', () => {
    const strict = imageParameterPresets('gpt-image-1')
    expect(delegatedPlan({ prompt: '猫', size: '1536x1024', quality: 'medium' }, strict)).toEqual({
      frames: [{ prompt: '猫' }], only: false, size: '1536x1024', quality: 'medium',
    })
    expect(delegatedPlan({ prompt: '猫', aspectRatio: '4:3', size: 'auto', quality: 'auto' }, strict)).toEqual({
      frames: [{ prompt: '猫' }], only: false, aspectRatio: '4:3',
    })
    expect(() => delegatedPlan({ prompt: '猫', size: '2048x2048' }, strict)).toThrow('未声明该尺寸')
    expect(() => delegatedPlan({ prompt: '猫', quality: 'ultra' }, strict)).toThrow('未声明该画质')

    const flare = imageParameterPresets('gpt-image-2.6-flare')
    expect(flare.imageSizes).toBeUndefined()
    expect(delegatedPlan({ prompt: '猫', aspectRatio: '4:3', size: '2048x1536', quality: 'high' }, flare)).toEqual({
      frames: [{ prompt: '猫' }], only: false, aspectRatio: '4:3', size: '2048x1536', quality: 'high',
    })
    expect(delegatedPlan({ prompt: '猫', size: '4096x3072' }, flare)).toEqual({
      frames: [{ prompt: '猫' }], only: false, size: '4096x3072',
    })
    expect(() => delegatedPlan({ prompt: '猫', aspectRatio: '4:3', size: '1920x1080' }, flare)).toThrow('比例不一致')
    expect(() => delegatedPlan({ prompt: '猫', size: '7680x4320' }, flare)).toThrow('不超过 4K')
    expect(() => delegatedPlan({ prompt: '猫', quality: 'ultra' }, flare)).toThrow('未声明该画质')
  })

  it('parses optional explicit model name and rejects invalid or control-character values', () => {
    expect(delegatedPlan({ prompt: '天宫大场景', model: '  gpt-image-2.6-sunburst  ' })).toEqual({
      frames: [{ prompt: '天宫大场景' }], only: false, model: 'gpt-image-2.6-sunburst',
    })
    expect(() => delegatedPlan({ prompt: '天宫', model: '' })).toThrow('有效图像模型名称')
    expect(() => delegatedPlan({ prompt: '天宫', model: '   ' })).toThrow('有效图像模型名称')
    expect(() => delegatedPlan({ prompt: '天宫', model: 123 })).toThrow('图像模型 ID 或名称字符串')
    expect(() => delegatedPlan({ prompt: '天宫', model: 'bad\nmodel' })).toThrow('有效图像模型名称')
    expect(() => delegatedPlan({ prompt: '天宫', model: 'x'.repeat(257) })).toThrow('有效图像模型名称')
  })
})
