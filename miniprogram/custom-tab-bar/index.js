const navigation = require('../utils/main-navigation');
Component({
  data: { selected: 0, hidden: false, items: navigation.items },
  methods: { switchTab: navigation.switchTab }
});
