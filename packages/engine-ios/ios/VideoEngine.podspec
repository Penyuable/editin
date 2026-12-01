require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'VideoEngine'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = 'UNLICENSED'
  s.author         = 'Klipr'
  s.homepage       = 'https://klipr.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
  s.frameworks = 'AVFoundation', 'Metal', 'MetalKit', 'CoreVideo', 'CoreText', 'CoreImage'
  s.source_files = '**/*.{h,m,mm,swift}'
  s.exclude_files = 'Tests/**/*'

  s.test_spec 'Tests' do |t|
    t.source_files = 'Tests/**/*.swift'
    t.resources = ['../../project-model/test-vectors/*.json', '../../project-model/test/fixtures/*.json', '../../shaders/goldens/*']
  end
end
